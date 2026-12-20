import { describe, expect, it, vi } from 'vitest';
import { IDBFactory } from 'fake-indexeddb';
import { IndexedDbOfflineCommandStore } from '../../../../services/sync/offline-command-store';
import { OfflineSyncCommandCoordinator } from '../../../../services/sync/offline-sync-command-coordinator';
import {
  createOfflineSyncCommand,
  type OfflineSyncCommandEnvelope,
} from '../../../../services/sync/offline-sync-command-envelope';
import {
  reconcileOfflineSyncCommandReceipt,
  replayOfflineSyncCommand,
} from './offline-sync-command-replay-adapter';
import { OfflineSyncCommandReplayProcessor } from './offline-sync-command-replay-processor';
import type { RetryOperationHandler } from './retry-queue.types';

const OWNER = 'owner-reconcile-evidence';
const PARENT = 'parent-reconcile-operation';
const CHILD = 'child-reconcile-operation';
const OLD_DECISION = 'prior-receipt-unclear';
const OLD_RAW = { row: { operationId: PARENT, rawVersion: 1 } };
const EVIDENCE_REASON = 'replay-reconciliation-evidence';

function handler(): RetryOperationHandler {
  return {
    pushTask: vi.fn(),
    deleteTask: vi.fn(),
    pushProject: vi.fn(),
    pushConnection: vi.fn(),
    isSessionExpired: () => false,
    isOnline: () => true,
    onProcessingStateChange: () => undefined,
  };
}

function dependencyCommand(
  operationId: string,
  dependencyOperationIds: string[],
  nowMs: number,
  status: 'pending' | 'unknown' = 'pending',
): OfflineSyncCommandEnvelope {
  return createOfflineSyncCommand({
    ownerUserId: OWNER,
    installationId: 'install-evidence',
    deviceId: 'device-evidence',
    entityType: 'task',
    entityId: `entity-${operationId}`,
    command: 'task.update',
    intent: {},
    normalizedResultPatch: { id: `entity-${operationId}`, content: operationId },
    operationId,
    dependencyOperationIds,
    nowMs,
    status,
  });
}

async function seedParentAndChild(store: IndexedDbOfflineCommandStore): Promise<void> {
  const coordinator = new OfflineSyncCommandCoordinator({ store });
  await coordinator.commitEnvelope(dependencyCommand(PARENT, [], 1_000), {
    id: `entity-${PARENT}`,
    content: PARENT,
  });
  await coordinator.commitEnvelope(dependencyCommand(CHILD, [PARENT], 2_000), {
    id: `entity-${CHILD}`,
    content: CHILD,
  });
}

async function seedUnknownParentWithOldEvidence(store: IndexedDbOfflineCommandStore): Promise<void> {
  await store.updateReplayResult({
    ownerUserId: OWNER,
    operationId: PARENT,
    status: 'unknown',
    expectedStatus: 'pending',
    decision: OLD_DECISION,
    rawResponse: OLD_RAW,
    updatedAt: '2026-12-06T00:00:01.000Z',
  });
}

function evidenceRecords(exported: Awaited<ReturnType<typeof exportOwner>>) {
  return exported.quarantine.filter(item => item.reason === EVIDENCE_REASON
    || (item.raw as { kind?: unknown } | null)?.kind === 'replay-reconciliation-evidence');
}

function exportOwner(store: IndexedDbOfflineCommandStore): ReturnType<IndexedDbOfflineCommandStore['exportOwner']> {
  return store.exportOwner<OfflineSyncCommandEnvelope, unknown>(OWNER);
}

describe('offline command replay reconciliation evidence', () => {
  it('atomically saves a fresh settled receipt before ACKing a parent, releasing its child, and restoring the export', async () => {
    const dbName = 'replay-fresh-settled-reconciliation-proof';
    const store = new IndexedDbOfflineCommandStore({ indexedDb: new IDBFactory(), dbName });
    await seedParentAndChild(store);
    await seedUnknownParentWithOldEvidence(store);
    const freshReceipt = {
      status: 'applied',
      operationId: PARENT,
      domainApplyStatus: 'applied',
      appliedToDomainTables: true,
      domainApplyResult: { status: 'applied', stale_payload: false },
      raw: { status: 'applied', operationId: PARENT, receiptVersion: 2 },
    };
    const dispatch = vi.fn().mockResolvedValue({ success: true });
    const processor = new OfflineSyncCommandReplayProcessor({
      store,
      ownerUserId: OWNER,
      handler: handler(),
      now: () => '2026-12-06T00:00:05.000Z',
      replayOptions: {
        commands: { 'task.update': dispatch },
        reconcileUnknownOutcome: vi.fn().mockResolvedValue({
          outcome: 'settled',
          decision: 'fresh-settled',
          rawResponse: freshReceipt,
          serverUpdatedAt: '2026-12-06T00:00:04.000Z',
        }),
      },
    });

    await expect(processor.drain()).resolves.toEqual({
      attempted: 2,
      acked: 2,
      rejected: 0,
      unknown: 0,
      unsupported: 0,
    });
    expect(dispatch).toHaveBeenCalledOnce();
    expect(dispatch.mock.calls[0][0]).toMatchObject({ operationId: CHILD });

    const exported = await exportOwner(store);
    expect(exported.commands.find(item => item.operationId === PARENT)).toMatchObject({
      status: 'acked',
      command: {
        status: 'acked',
        decision: 'fresh-settled',
        rawResponse: freshReceipt,
      },
    });
    expect(exported.audits.find(item => item.operationId === PARENT)).toMatchObject({
      queueResult: 'acked',
      remoteDecision: 'fresh-settled',
      remoteResponse: freshReceipt,
      serverUpdatedAt: '2026-12-06T00:00:04.000Z',
    });
    const evidence = evidenceRecords(exported);
    expect(evidence).toHaveLength(1);
    expect(evidence[0].reason).toBe(EVIDENCE_REASON);
    expect(evidence[0].key).toMatch(
      new RegExp(`^${OWNER}:quarantine:reconciliation:${PARENT}:[0-9a-f-]{36}$`),
    );
    expect(evidence[0].quarantinedAt).toBe('2026-12-06T00:00:05.000Z');
    expect(evidence[0].raw).toMatchObject({
      kind: 'replay-reconciliation-evidence',
      command: expect.objectContaining({ operationId: PARENT, command: 'task.update' }),
      priorAudit: expect.objectContaining({
        ownerUserId: OWNER,
        operationId: PARENT,
        queueResult: 'unknown',
        remoteDecision: OLD_DECISION,
        remoteResponse: OLD_RAW,
      }),
      reconciliation: {
        decision: 'fresh-settled',
        rawResponse: freshReceipt,
        serverUpdatedAt: '2026-12-06T00:00:04.000Z',
        reconciledAt: expect.any(String),
      },
    });
    expect(evidence[0].raw).not.toHaveProperty('dispatch');
    expect(exported.conflictEvidence).toEqual([]);

    const restored = new IndexedDbOfflineCommandStore({
      indexedDb: new IDBFactory(),
      dbName: 'restored-replay-fresh-settled-reconciliation-proof',
    });
    await restored.restoreOwner(exported);
    expect(await exportOwner(restored)).toEqual(exported);
  });

  it.each(['audit-read', 'audit-owner', 'proof-write'] as const)(
    'does not ACK or release the child when reconciliation proof storage fails (%s)',
    async (failure) => {
      const store = new IndexedDbOfflineCommandStore({
        indexedDb: new IDBFactory(),
        dbName: `replay-proof-failure-${failure}`,
      });
      await seedParentAndChild(store);
      await seedUnknownParentWithOldEvidence(store);
      const before = await exportOwner(store);
      if (failure === 'audit-read') {
        vi.spyOn(store, 'getAudit').mockRejectedValue(new Error('audit read failed'));
      } else if (failure === 'audit-owner') {
        const getAudit = store.getAudit.bind(store);
        vi.spyOn(store, 'getAudit').mockImplementation(async (ownerUserId, operationId) => {
          const audit = await getAudit(ownerUserId, operationId);
          return audit ? { ...audit, ownerUserId: 'foreign-owner' } : audit;
        });
      } else {
        const update = store.updateReplayResult.bind(store);
        vi.spyOn(store, 'updateReplayResult').mockImplementation(async request => {
          if (request.quarantineEvidence?.reason === EVIDENCE_REASON) {
            throw new Error('atomic proof write failed');
          }
          return update(request);
        });
      }
      const dispatch = vi.fn().mockResolvedValue({ success: true });
      const processor = new OfflineSyncCommandReplayProcessor({
        store,
        ownerUserId: OWNER,
        handler: handler(),
        now: () => '2026-12-06T00:00:06.000Z',
        replayOptions: {
          commands: { 'task.update': dispatch },
          reconcileUnknownOutcome: vi.fn().mockResolvedValue({
            outcome: 'settled',
            decision: 'fresh-settled',
            rawResponse: { row: 'fresh-proof' },
          }),
        },
      });

      await expect(processor.drain()).resolves.toEqual({
        attempted: 1,
        acked: 0,
        rejected: 0,
        unknown: 0,
        unsupported: 0,
      });
      expect(dispatch).not.toHaveBeenCalled();
      const after = await exportOwner(store);
      expect(after.commands.find(item => item.operationId === PARENT)?.status).toBe('unknown');
      expect(after.commands.find(item => item.operationId === CHILD)?.status).toBe('pending');
      expect(after.audits.find(item => item.operationId === PARENT)).toEqual(
        before.audits.find(item => item.operationId === PARENT),
      );
      expect(evidenceRecords(after)).toEqual([]);
    },
  );

  it('keeps distinct flat per-attempt reconciliation evidence across repeated unknown and settled attempts', async () => {
    const store = new IndexedDbOfflineCommandStore({
      indexedDb: new IDBFactory(),
      dbName: 'replay-repeated-reconciliation-proof',
    });
    await seedParentAndChild(store);
    await seedUnknownParentWithOldEvidence(store);
    const firstReceipt = { row: { operationId: PARENT, attempt: 1 } };
    const first = new OfflineSyncCommandReplayProcessor({
      store,
      ownerUserId: OWNER,
      handler: handler(),
      now: () => '2026-12-06T00:00:07.000Z',
      replayOptions: {
        commands: { 'task.update': vi.fn().mockResolvedValue({ success: true }) },
        reconcileUnknownOutcome: vi.fn().mockResolvedValue({
          outcome: 'unknown',
          decision: 'fresh-unclear-1',
          rawResponse: firstReceipt,
        }),
      },
    });
    await expect(first.drain()).resolves.toEqual({
      attempted: 1,
      acked: 0,
      rejected: 0,
      unknown: 1,
      unsupported: 0,
    });

    const secondReceipt = { row: { operationId: PARENT, attempt: 2 } };
    const second = new OfflineSyncCommandReplayProcessor({
      store,
      ownerUserId: OWNER,
      handler: handler(),
      now: () => '2026-12-06T00:00:09.000Z',
      replayOptions: {
        commands: { 'task.update': vi.fn().mockResolvedValue({ success: true }) },
        reconcileUnknownOutcome: vi.fn().mockResolvedValue({
          outcome: 'settled',
          decision: 'fresh-settled-2',
          rawResponse: secondReceipt,
        }),
      },
    });
    await expect(second.drain()).resolves.toEqual({
      attempted: 2,
      acked: 2,
      rejected: 0,
      unknown: 0,
      unsupported: 0,
    });

    const exported = await exportOwner(store);
    const evidence = evidenceRecords(exported);
    expect(evidence).toHaveLength(2);
    expect(new Set(evidence.map(item => item.key)).size).toBe(2);
    for (const item of evidence) {
      const raw = item.raw as Record<string, unknown>;
      expect(item.key).toMatch(new RegExp(`^${OWNER}:quarantine:reconciliation:${PARENT}:[0-9a-f-]{36}$`));
      expect(raw).toHaveProperty('command');
      expect(raw).toHaveProperty('priorAudit');
      expect(raw).toHaveProperty('reconciliation');
      expect(raw).not.toHaveProperty('dispatch');
      expect(raw['priorAudit']).not.toHaveProperty('priorAudit');
    }
    const firstEvidence = evidence.find(item =>
      (item.raw as { reconciliation?: { decision?: string } }).reconciliation?.decision === 'fresh-unclear-1');
    const secondEvidence = evidence.find(item =>
      (item.raw as { reconciliation?: { decision?: string } }).reconciliation?.decision === 'fresh-settled-2');
    expect(firstEvidence?.raw).toMatchObject({
      priorAudit: { remoteDecision: OLD_DECISION, remoteResponse: OLD_RAW },
      reconciliation: { rawResponse: firstReceipt },
    });
    expect(secondEvidence?.raw).toMatchObject({
      priorAudit: {
        queueResult: 'unknown',
        remoteDecision: 'fresh-unclear-1',
        remoteResponse: firstReceipt,
      },
      reconciliation: { rawResponse: secondReceipt },
    });

    const restored = new IndexedDbOfflineCommandStore({
      indexedDb: new IDBFactory(),
      dbName: 'restored-replay-repeated-reconciliation-proof',
    });
    await restored.restoreOwner(exported);
    expect(await exportOwner(restored)).toEqual(exported);
  });

  it('keeps an existing fixed reject quarantine and adds a unique attempt proof without overwriting history', async () => {
    const store = new IndexedDbOfflineCommandStore({
      indexedDb: new IDBFactory(),
      dbName: 'replay-reject-proof-history',
    });
    await seedParentAndChild(store);
    await seedUnknownParentWithOldEvidence(store);
    const legacyKey = `${OWNER}:quarantine:replay:${PARENT}`;
    await store.quarantine({
      ownerUserId: OWNER,
      reason: 'remote-replay-not-applied:legacy-reject',
      raw: { legacy: 'keep-me' },
      quarantinedAt: '2026-12-01T00:00:00.000Z',
      key: legacyKey,
    });
    const freshReceipt = { row: { operationId: PARENT, attempt: 'reject-proof' } };
    const dispatch = vi.fn().mockResolvedValue({
      success: false,
      decision: 'fresh-remote-reject',
      rawResponse: { error: 'fresh rejection' },
    });
    const processor = new OfflineSyncCommandReplayProcessor({
      store,
      ownerUserId: OWNER,
      handler: handler(),
      now: () => '2026-12-06T00:00:11.000Z',
      replayOptions: {
        commands: { 'task.update': dispatch },
        reconcileUnknownOutcome: vi.fn().mockResolvedValue({
          outcome: 'replay',
          decision: 'fresh-replay-authorized',
          rawResponse: freshReceipt,
        }),
      },
    });

    await expect(processor.drain()).resolves.toEqual({
      attempted: 1,
      acked: 0,
      rejected: 1,
      unknown: 0,
      unsupported: 0,
    });
    const exported = await exportOwner(store);
    expect(exported.commands.find(item => item.operationId === PARENT)?.status).toBe('rejected');
    expect(exported.commands.find(item => item.operationId === CHILD)?.status).toBe('pending');
    expect(exported.quarantine.find(item => item.key === legacyKey)).toEqual({
      key: legacyKey,
      ownerUserId: OWNER,
      reason: 'remote-replay-not-applied:legacy-reject',
      raw: { legacy: 'keep-me' },
      quarantinedAt: '2026-12-01T00:00:00.000Z',
      schemaVersion: 1,
    });
    const proof = exported.quarantine.find(item =>
      item.key !== legacyKey
      && (item.raw as { kind?: unknown } | null)?.kind === 'replay-reconciliation-evidence');
    expect(proof?.key).toMatch(
      new RegExp(`^${OWNER}:quarantine:reconciliation:${PARENT}:[0-9a-f-]{36}$`),
    );
    expect(proof?.reason).toBe('remote-replay-not-applied:fresh-remote-reject');
    expect(proof?.raw).toMatchObject({
      kind: 'replay-reconciliation-evidence',
      priorAudit: { remoteDecision: OLD_DECISION, remoteResponse: OLD_RAW },
      reconciliation: {
        decision: 'fresh-replay-authorized',
        rawResponse: freshReceipt,
      },
      dispatch: {
        status: 'replayed',
        success: false,
        decision: 'fresh-remote-reject',
        rawResponse: { error: 'fresh rejection' },
      },
    });
  });

  it('does not publish reconciliation proof when the runtime owner guard fails while reading prior audit', async () => {
    const store = new IndexedDbOfflineCommandStore({
      indexedDb: new IDBFactory(),
      dbName: 'replay-proof-owner-invalid',
    });
    await seedParentAndChild(store);
    await seedUnknownParentWithOldEvidence(store);
    const before = await exportOwner(store);
    let current = true;
    const getAudit = store.getAudit.bind(store);
    vi.spyOn(store, 'getAudit').mockImplementation(async (ownerUserId, operationId) => {
      const audit = await getAudit(ownerUserId, operationId);
      current = false;
      return audit;
    });
    const processor = new OfflineSyncCommandReplayProcessor({
      store,
      ownerUserId: OWNER,
      handler: handler(),
      isCurrent: () => current,
      replayOptions: {
        commands: { 'task.update': vi.fn() },
        reconcileUnknownOutcome: vi.fn().mockResolvedValue({
          outcome: 'settled',
          rawResponse: { row: 'must-not-publish' },
        }),
      },
    });

    await expect(processor.drain()).resolves.toEqual({
      attempted: 1,
      acked: 0,
      rejected: 0,
      unknown: 0,
      unsupported: 0,
    });
    const after = await exportOwner(store);
    expect(after.commands).toEqual(before.commands);
    expect(after.audits).toEqual(before.audits);
    expect(after.quarantine).toEqual(before.quarantine);
  });

  it('atomically preserves fresh reconciliation evidence when an authorized resend throws', async () => {
    const store = new IndexedDbOfflineCommandStore({
      indexedDb: new IDBFactory(),
      dbName: 'replay-proof-transport-error-after-reconcile',
    });
    await seedParentAndChild(store);
    await seedUnknownParentWithOldEvidence(store);
    const freshReceipt = { row: { operationId: PARENT, allowedResend: true } };
    const dispatch = vi.fn().mockRejectedValue(new Error('network reset'));
    const processor = new OfflineSyncCommandReplayProcessor({
      store,
      ownerUserId: OWNER,
      handler: handler(),
      now: () => '2026-12-06T00:00:15.000Z',
      replayOptions: {
        commands: { 'task.update': dispatch },
        reconcileUnknownOutcome: vi.fn().mockResolvedValue({
          outcome: 'replay',
          decision: 'fresh-replay-authorized',
          rawResponse: freshReceipt,
        }),
      },
    });

    await expect(processor.drain()).resolves.toEqual({
      attempted: 1,
      acked: 0,
      rejected: 0,
      unknown: 1,
      unsupported: 0,
    });
    expect(dispatch).toHaveBeenCalledOnce();
    const exported = await exportOwner(store);
    expect(exported.commands.find(item => item.operationId === PARENT)?.status).toBe('unknown');
    expect(exported.commands.find(item => item.operationId === CHILD)?.status).toBe('pending');
    const evidence = evidenceRecords(exported);
    expect(evidence).toHaveLength(1);
    expect(evidence[0].raw).toMatchObject({
      kind: 'replay-reconciliation-evidence',
      priorAudit: { remoteDecision: OLD_DECISION, remoteResponse: OLD_RAW },
      reconciliation: {
        decision: 'fresh-replay-authorized',
        rawResponse: freshReceipt,
      },
      dispatch: {
        status: 'unknown',
        decision: 'transport-error',
        rawResponse: { error: 'network reset' },
      },
    });
  });

  it('keeps an existing fixed unsupported quarantine and adds a unique attempt proof without overwriting history', async () => {
    const store = new IndexedDbOfflineCommandStore({
      indexedDb: new IDBFactory(),
      dbName: 'replay-unsupported-proof-history',
    });
    const coordinator = new OfflineSyncCommandCoordinator({ store });
    const parentOperationId = 'unsupported-parent-operation';
    const childOperationId = 'unsupported-child-operation';
    await coordinator.commitEnvelope(createOfflineSyncCommand({
      ownerUserId: OWNER,
      installationId: 'install-evidence',
      deviceId: 'device-evidence',
      entityType: 'preference',
      entityId: 'entity-preference',
      command: 'preference.delete',
      intent: {},
      normalizedResultPatch: { id: 'entity-preference' },
      operationId: parentOperationId,
      nowMs: 1_000,
      status: 'unknown',
    }), { id: 'entity-preference' });
    await coordinator.commitEnvelope(createOfflineSyncCommand({
      ownerUserId: OWNER,
      installationId: 'install-evidence',
      deviceId: 'device-evidence',
      entityType: 'task',
      entityId: 'entity-unsupported-child',
      command: 'task.update',
      intent: {},
      normalizedResultPatch: { id: 'entity-unsupported-child', content: 'child' },
      operationId: childOperationId,
      dependencyOperationIds: [parentOperationId],
      nowMs: 2_000,
    }), { id: 'entity-unsupported-child', content: 'child' });
    const legacyKey = `${OWNER}:quarantine:unsupported:${parentOperationId}`;
    await store.quarantine({
      ownerUserId: OWNER,
      reason: 'intentionally-quarantined-command',
      raw: { legacyUnsupported: true },
      quarantinedAt: '2026-12-01T00:00:00.000Z',
      key: legacyKey,
    });
    const freshReceipt = { row: { operationId: parentOperationId, unsupportedAttempt: true } };
    const dispatch = vi.fn().mockResolvedValue({ success: true });
    const processor = new OfflineSyncCommandReplayProcessor({
      store,
      ownerUserId: OWNER,
      handler: handler(),
      now: () => '2026-12-06T00:00:16.000Z',
      replayOptions: {
        commands: { 'task.update': dispatch },
        reconcileUnknownOutcome: vi.fn().mockResolvedValue({
          outcome: 'replay',
          decision: 'fresh-replay-authorized',
          rawResponse: freshReceipt,
        }),
      },
    });

    await expect(processor.drain()).resolves.toEqual({
      attempted: 1,
      acked: 0,
      rejected: 0,
      unknown: 0,
      unsupported: 1,
    });
    expect(dispatch).not.toHaveBeenCalled();
    const exported = await exportOwner(store);
    expect(exported.commands.find(item => item.operationId === parentOperationId)?.status).toBe('rejected');
    expect(exported.commands.find(item => item.operationId === childOperationId)?.status).toBe('pending');
    expect(exported.quarantine.find(item => item.key === legacyKey)).toEqual({
      key: legacyKey,
      ownerUserId: OWNER,
      reason: 'intentionally-quarantined-command',
      raw: { legacyUnsupported: true },
      quarantinedAt: '2026-12-01T00:00:00.000Z',
      schemaVersion: 1,
    });
    const proof = exported.quarantine.find(item =>
      item.key !== legacyKey
      && (item.raw as { kind?: unknown } | null)?.kind === 'replay-reconciliation-evidence');
    expect(proof?.key).toMatch(
      new RegExp(`^${OWNER}:quarantine:reconciliation:${parentOperationId}:[0-9a-f-]{36}$`),
    );
    expect(proof?.reason).toBe('intentionally-quarantined-command');
    expect(proof?.raw).toMatchObject({
      kind: 'replay-reconciliation-evidence',
      legacyQuarantineReason: 'intentionally-quarantined-command',
      reconciliation: {
        decision: 'fresh-replay-authorized',
        rawResponse: freshReceipt,
      },
    });
  });

  it('does not fabricate fresh proof for a legacy enum reconciliation', async () => {
    const store = new IndexedDbOfflineCommandStore({
      indexedDb: new IDBFactory(),
      dbName: 'replay-legacy-enum-no-proof',
    });
    await seedParentAndChild(store);
    await seedUnknownParentWithOldEvidence(store);
    const dispatch = vi.fn().mockResolvedValue({ success: true });
    const processor = new OfflineSyncCommandReplayProcessor({
      store,
      ownerUserId: OWNER,
      handler: handler(),
      replayOptions: {
        commands: { 'task.update': dispatch },
        reconcileUnknownOutcome: vi.fn().mockResolvedValue('settled'),
      },
    });

    await expect(processor.drain()).resolves.toEqual({
      attempted: 2,
      acked: 2,
      rejected: 0,
      unknown: 0,
      unsupported: 0,
    });
    const exported = await exportOwner(store);
    expect(evidenceRecords(exported)).toEqual([]);
    expect(exported.audits.find(item => item.operationId === PARENT)).toMatchObject({
      queueResult: 'acked',
      remoteDecision: OLD_DECISION,
      remoteResponse: OLD_RAW,
    });
  });

  it('keeps the parent sent and does not release the child when proof read fails after an authorized resend', async () => {
    const store = new IndexedDbOfflineCommandStore({
      indexedDb: new IDBFactory(),
      dbName: 'replay-proof-read-fails-after-resend',
    });
    await seedParentAndChild(store);
    await seedUnknownParentWithOldEvidence(store);
    const dispatch = vi.fn().mockResolvedValue({ success: true });
    vi.spyOn(store, 'getAudit').mockRejectedValue(new Error('audit read failed after resend'));
    const processor = new OfflineSyncCommandReplayProcessor({
      store,
      ownerUserId: OWNER,
      handler: handler(),
      replayOptions: {
        commands: { 'task.update': dispatch },
        reconcileUnknownOutcome: vi.fn().mockResolvedValue({
          outcome: 'replay',
          decision: 'fresh-replay-authorized',
          rawResponse: { row: 'fresh-proof' },
        }),
      },
    });

    await expect(processor.drain()).resolves.toEqual({
      attempted: 1,
      acked: 0,
      rejected: 0,
      unknown: 0,
      unsupported: 0,
    });
    expect(dispatch).toHaveBeenCalledOnce();
    const exported = await exportOwner(store);
    expect(exported.commands.find(item => item.operationId === PARENT)?.status).toBe('sent');
    expect(exported.commands.find(item => item.operationId === CHILD)?.status).toBe('pending');
    expect(evidenceRecords(exported)).toEqual([]);
  });
});

describe('offline command replay rich reconciliation adapter outcomes', () => {
  it('keeps an offline-command-not-found readback as replay evidence instead of an ACK', async () => {
    const candidate = dependencyCommand('operation-not-found', [], 1_000, 'unknown');
    const readback = {
      status: 'applied' as const,
      operationId: candidate.operationId,
      reason: 'offline-command-not-found',
      raw: { status: 'offline-command-not-found', operationId: candidate.operationId },
    };
    const outcome = reconcileOfflineSyncCommandReceipt(candidate, readback);
    expect(outcome).toBe('replay');
    const dispatch = vi.fn().mockResolvedValue({ success: true });
    const beforeDispatch = vi.fn().mockResolvedValue(true);
    const result = await replayOfflineSyncCommand(
      candidate,
      handler(),
      {
        commands: { 'task.update': dispatch },
        beforeDispatch,
        now: () => '2026-12-06T00:00:12.000Z',
        reconcileUnknownOutcome: vi.fn().mockResolvedValue({
          outcome,
          decision: 'offline-command-not-found',
          rawResponse: readback,
        }),
        captureRemoteEvidence: true,
      },
    );

    expect(beforeDispatch).toHaveBeenCalledOnce();
    expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ operationId: candidate.operationId }));
    expect(result).toMatchObject({
      status: 'replayed',
      success: true,
      reconciliationEvidence: {
        decision: 'offline-command-not-found',
        rawResponse: readback,
        reconciledAt: '2026-12-06T00:00:12.000Z',
      },
    });
  });

  it('attaches fresh reconciliation evidence to settled ACK and deferred results without dispatching', async () => {
    const readback = { row: 'fresh-readback' };
    const dispatch = vi.fn().mockResolvedValue(true);
    const unknown = dependencyCommand('operation-cleared', [], 1_000, 'unknown');
    const settled = await replayOfflineSyncCommand(
      unknown,
      handler(),
      {
        commands: { 'task.update': dispatch },
        now: () => '2026-12-06T00:00:13.000Z',
        reconcileUnknownOutcome: vi.fn().mockResolvedValue({
          outcome: 'settled',
          decision: 'fresh-settled',
          rawResponse: readback,
        }),
      },
    );
    expect(settled).toMatchObject({
      status: 'acked',
      reconciliationEvidence: {
        decision: 'fresh-settled',
        rawResponse: readback,
        reconciledAt: '2026-12-06T00:00:13.000Z',
      },
    });

    let current = true;
    const deferredCommand = dependencyCommand('operation-deferred', [], 1_000, 'unknown');
    const deferred = await replayOfflineSyncCommand(deferredCommand, handler(), {
      commands: { 'task.update': dispatch },
      isCurrent: () => current,
      reconcileUnknownOutcome: vi.fn().mockImplementation(async () => {
        current = false;
        return {
          outcome: 'settled',
          decision: 'fresh-settled',
          rawResponse: readback,
        };
      }),
      now: () => '2026-12-06T00:00:14.000Z',
    });
    expect(deferred).toMatchObject({
      status: 'deferred',
      reason: 'pre-dispatch-fence',
      reconciliationEvidence: {
        decision: 'fresh-settled',
        rawResponse: readback,
        reconciledAt: '2026-12-06T00:00:14.000Z',
      },
    });
    expect(dispatch).not.toHaveBeenCalled();
  });
});
