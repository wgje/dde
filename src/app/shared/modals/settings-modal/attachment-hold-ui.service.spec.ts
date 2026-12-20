import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ActionQueueService } from '../../../../services/action-queue.service';
import { AttachmentUploadOutboxService } from '../../../../services/attachment-upload-outbox.service';
import { AttachmentRestoreHoldRegistryService } from '../../../../services/attachment-restore-hold-registry.service';
import { RetryQueueService } from '../../../core/services/sync/retry-queue.service';
import { AuthService } from '../../../../services/auth.service';
import {
  AttachmentRestoreHoldReconcileIdentityError,
  AttachmentRestoreHoldReconciliationService,
} from '../../../../services/attachment-restore-hold-reconciliation.service';
import type { AttachmentRestoreHoldRegistryRecord } from '../../../../services/attachment-restore-hold-registry.types';
import {
  AttachmentHoldUiService,
  attachmentHoldCanRetryAbandoned,
  attachmentHoldCanVerify,
  attachmentHoldReleaseModes,
  attachmentHoldStatus,
} from './attachment-hold-ui.service';

function record(overrides: Partial<AttachmentRestoreHoldRegistryRecord> = {}): AttachmentRestoreHoldRegistryRecord {
  return {
    schemaVersion: 1, key: 'k', ownerUserId: 'owner-1', runId: 'run-1', actionQueueRestoreRunId: 'aq-1',
    sourceKind: 'local-file', sourceChecksum: null, phase: 'restored-local', origin: 'live',
    expectedDigest: 'sha256:abc', observedDigest: null, objectCount: 3, missingCount: 0,
    completedBatches: 1, totalBatches: 1, failedBatchIndex: null,
    createdAt: '2026-12-13T00:00:00.000Z', updatedAt: '2026-12-13T01:00:00.000Z', lastObservedAt: null,
    lastError: null, release: null, abandonEvidence: null, serverState: 'holding', conflict: null, conflicts: [],
    history: [{ at: '2026-12-13T01:00:00.000Z', phase: 'restored-local', code: 'restore-completed' }],
    revision: 4,
    ...overrides,
  };
}

describe('attachmentHoldReleaseModes', () => {
  it('offers published only when the local queue and upload outbox are settled', () => {
    expect(attachmentHoldReleaseModes(record(), 'settled')).toEqual(['published', 'settled']);
    expect(attachmentHoldReleaseModes(record(), 'pending')).toEqual(['settled']);
    expect(attachmentHoldReleaseModes(record(), 'unknown')).toEqual(['settled']);
  });

  it('never offers release for imported, stale, or digest-less evidence', () => {
    expect(attachmentHoldReleaseModes(record({ origin: 'imported' }), 'settled')).toEqual([]);
    expect(attachmentHoldReleaseModes(record({ phase: 'stale' }), 'settled')).toEqual([]);
    expect(attachmentHoldReleaseModes(record({ expectedDigest: null }), 'settled')).toEqual([]);
    expect(attachmentHoldReleaseModes(record({ history: [] }), 'settled')).toEqual([]);
  });

  it('requires rollback evidence before abandoning', () => {
    const abandonPending = record({ phase: 'abandon-pending', abandonEvidence: null });
    expect(attachmentHoldReleaseModes(abandonPending, 'settled')).toEqual([]);
    expect(attachmentHoldReleaseModes({ ...abandonPending, abandonEvidence: 'rollback-complete' }, 'settled')).toEqual(['abandoned']);
  });

  it('offers read-back only for a durable unknown or not-ready release', () => {
    const unknown = record({ phase: 'needs-review', release: { mode: 'published', requestedAt: '2026-12-13T01:00:00.000Z',
      result: 'unknown', releasedAt: null, objectCount: 3 } });
    expect(attachmentHoldCanVerify(unknown)).toBe(true);
    expect(attachmentHoldCanVerify({ ...unknown, release: { ...unknown.release!, result: 'not-ready' } })).toBe(true);
    expect(attachmentHoldCanVerify(record())).toBe(false);
    expect(attachmentHoldCanVerify({ ...unknown, origin: 'imported' })).toBe(false);
    expect(attachmentHoldCanVerify({ ...unknown, expectedDigest: null })).toBe(false);
    expect(attachmentHoldCanVerify({ ...unknown, phase: 'release-pending' })).toBe(true);
    expect(attachmentHoldCanVerify({ ...unknown, phase: 'restored-local' })).toBe(false);
  });

  it('allows abandoned retry only after a fresh holding read-back', () => {
    const abandoned = record({ phase: 'needs-review', abandonEvidence: 'rollback-complete',
      release: { mode: 'abandoned', requestedAt: '2026-12-13T01:00:00.000Z',
        result: 'unknown', releasedAt: null, objectCount: 3 } });
    expect(attachmentHoldCanRetryAbandoned(abandoned, false)).toBe(false);
    expect(attachmentHoldCanRetryAbandoned(abandoned, true)).toBe(true);
    expect(attachmentHoldCanRetryAbandoned({ ...abandoned, release: { ...abandoned.release!, mode: 'published' } }, true)).toBe(false);
    expect(attachmentHoldCanRetryAbandoned({ ...abandoned, abandonEvidence: null }, true)).toBe(false);
    expect(attachmentHoldCanRetryAbandoned({ ...abandoned, origin: 'imported' }, true)).toBe(false);
    expect(attachmentHoldCanRetryAbandoned({ ...abandoned, expectedDigest: null }, true)).toBe(false);
  });

  it('labels unresolved phases without claiming success', () => {
    expect(attachmentHoldStatus(record({ phase: 'stale' }))).toBe('服务端不一致');
    expect(attachmentHoldStatus(record({ phase: 'needs-review' }))).toBe('需人工核对');
    expect(attachmentHoldStatus(record({ phase: 'released' }))).toBe('已结束');
    expect(attachmentHoldStatus(record({ origin: 'imported' }))).toBe('导入证据（只读）');
  });
});

describe('AttachmentHoldUiService', () => {
  const owner = signal<string | null>('owner-1');
  const exportSnapshot = vi.fn();
  const migrateLegacyUnconfirmed = vi.fn();
  const release = vi.fn();
  const verifyServerRelease = vi.fn();
  const retryAbandonedAfterHolding = vi.fn();
  const fence = signal('fence-1');
  const retryItems = signal<unknown[]>([]);
  const pendingActions = signal<unknown[]>([]);
  const deadLetters = signal<unknown[]>([]);
  const queueFrozen = signal(false);
  const storageFailure = signal(false);
  const loadState = vi.fn(() => 'loaded');
  const countPendingUploads = vi.fn(async () => 0);

  function snapshot(records: AttachmentRestoreHoldRegistryRecord[], malformed: unknown[] = []) {
    return { schemaVersion: 1, format: 'ATTACHMENT_RESTORE_HOLD_REGISTRY_V1', ownerUserId: 'owner-1',
      exportedAt: '2026-12-13T00:00:00.000Z', records, malformed } as never;
  }

  function create(): AttachmentHoldUiService {
    TestBed.configureTestingModule({
      providers: [
        AttachmentHoldUiService,
        { provide: AuthService, useValue: { currentUserId: owner, captureAuthIdentityFence: () => fence() } },
        { provide: AttachmentRestoreHoldReconciliationService, useValue: { release, verifyServerRelease, retryAbandonedAfterHolding } },
        { provide: AttachmentRestoreHoldRegistryService, useValue: { exportSnapshot, migrateLegacyUnconfirmed } },
        { provide: RetryQueueService, useValue: { getOwnerItemsSnapshot: () => ({ status: 'ready', items: retryItems() }) } },
        { provide: ActionQueueService, useValue: { pendingActions, deadLetterQueue: deadLetters, queueFrozen, storageFailure, getCurrentOwnerStorageLoadState: loadState } },
        { provide: AttachmentUploadOutboxService, useValue: { countPendingUploads } },
      ],
    });
    return TestBed.inject(AttachmentHoldUiService);
  }

  beforeEach(() => {
    TestBed.resetTestingModule();
    owner.set('owner-1');
    exportSnapshot.mockReset();
    migrateLegacyUnconfirmed.mockReset().mockResolvedValue({ migrated: 0, skipped: 0, rejected: 0 });
    release.mockReset();
    verifyServerRelease.mockReset();
    retryAbandonedAfterHolding.mockReset();
    fence.set('fence-1');
    retryItems.set([]);
    pendingActions.set([]);
    deadLetters.set([]);
    queueFrozen.set(false);
    storageFailure.set(false);
    loadState.mockReset().mockReturnValue('loaded');
    countPendingUploads.mockReset().mockResolvedValue(0);
  });

  it('lists only unresolved records and gates published on settlement', async () => {
    exportSnapshot.mockResolvedValue(snapshot([record(), record({ runId: 'done', phase: 'released' })]));
    const service = create();
    await service.refresh();
    expect(service.records().map(item => item.runId)).toEqual(['run-1']);
    expect(service.settlement()).toBe('settled');
    expect(service.entries()[0].modes).toEqual(['published', 'settled']);
  });

  it('rechecks settlement at click and refuses published when a retry arrives after refresh', async () => {
    exportSnapshot.mockResolvedValue(snapshot([record()]));
    const service = create();
    await service.refresh();
    expect(service.settlement()).toBe('settled');

    retryItems.set([{ id: 'retry-late' }]);
    await service.release('run-1', 'published');

    expect(release).not.toHaveBeenCalled();
    expect(service.notice()).toContain('不可释放');
  });

  it('refuses published when a retry is enqueued while release re-measures', async () => {
    exportSnapshot.mockResolvedValue(snapshot([record()]));
    countPendingUploads.mockResolvedValueOnce(0).mockImplementationOnce(async () => {
      retryItems.set([{ id: 'retry-during-release' }]);
      return 0;
    });
    const service = create();
    await service.refresh();
    await service.release('run-1', 'published');

    expect(release).not.toHaveBeenCalled();
    expect(service.notice()).toContain('不可释放');
  });

  it('re-reads queue and retry state after waiting for the upload outbox', async () => {
    exportSnapshot.mockResolvedValue(snapshot([record()]));
    countPendingUploads.mockImplementationOnce(async () => {
      retryItems.set([{ id: 'retry-during-upload-count' }]);
      return 0;
    });
    const service = create();
    await service.refresh();
    expect(service.settlement()).toBe('pending');
  });

  it('withholds published while an attachment upload is pending', async () => {
    exportSnapshot.mockResolvedValue(snapshot([record()]));
    countPendingUploads.mockResolvedValue(1);
    const service = create();
    await service.refresh();
    expect(service.settlement()).toBe('pending');
    expect(service.entries()[0].modes).toEqual(['settled']);
  });

  it('refuses a mode that the current evidence does not allow', async () => {
    exportSnapshot.mockResolvedValue(snapshot([record({ phase: 'stale' })]));
    const service = create();
    await service.refresh();
    await service.release('run-1', 'published');
    expect(release).not.toHaveBeenCalled();
    expect(service.notice()).toContain('不可释放');
  });

  it('reports the release outcome and refreshes the list', async () => {
    exportSnapshot.mockResolvedValue(snapshot([record()]));
    release.mockResolvedValue({ kind: 'released', mode: 'published', record: record(), server: { kind: 'released', runId: 'run-1', payloadDigest: 'sha256:abc', objectCount: 3, releasedAt: '2026-12-13T02:00:00.000Z', mode: 'published' } });
    const service = create();
    await service.refresh();
    await service.release('run-1', 'published');
    expect(release).toHaveBeenCalledWith({ ownerUserId: 'owner-1', runId: 'run-1', mode: 'published' });
    expect(service.notice()).toBe('保护已释放');
    expect(service.busyRunId()).toBeNull();
  });

  it('surfaces unreadable registry evidence without offering an action', async () => {
    exportSnapshot.mockResolvedValue(snapshot([], [{ key: 'bad', raw: null, reason: 'owner-mismatch' }]));
    const service = create();
    await service.refresh();
    expect(service.visible()).toBe(true);
    expect(service.entries()).toEqual([{ runId: 'malformed', status: '记录损坏', detail: '1 条无法解析', modes: [], canVerify: false, canRetryAbandoned: false }]);
  });

  it('reads one owner snapshot so terminal history cannot hide a later unresolved run', async () => {
    const history = Array.from({ length: 2100 }, (_, index) => record({ runId: `old-${index}`, phase: 'released' }));
    const unresolved = Array.from({ length: 1100 }, (_, index) => record({ runId: `held-${index}`, phase: 'held' }));
    exportSnapshot.mockResolvedValue(snapshot([...history, ...unresolved]));
    const service = create();
    await service.refresh();
    expect(exportSnapshot).toHaveBeenCalledTimes(1);
    expect(exportSnapshot).toHaveBeenCalledWith('owner-1');
    expect(service.records()).toHaveLength(1100);
    expect(service.records().some(item => item.phase === 'released')).toBe(false);
    expect(service.entries().some(entry => entry.runId === 'held-1099')).toBe(true);
  });

  it('drops all state when the same owner enters a new auth session during upload counting', async () => {
    exportSnapshot.mockResolvedValue(snapshot([record()]));
    countPendingUploads.mockImplementationOnce(async () => {
      fence.set('fence-2');
      return 0;
    });
    const service = create();
    await service.refresh();
    expect(service.records()).toEqual([]);
    expect(service.settlement()).toBe('unknown');
    expect(service.loading()).toBe(false);
  });

  it('does not let a stale refresh clear a newer owner snapshot or loading state', async () => {
    let resolveOld: (value: unknown) => void = () => undefined;
    exportSnapshot
      .mockImplementationOnce(() => new Promise(resolve => { resolveOld = resolve; }))
      .mockResolvedValueOnce(snapshot([record({ runId: 'new-run' })]));
    const service = create();
    const oldRefresh = service.refresh();
    await Promise.resolve();
    await service.refresh();
    expect(service.records().map(item => item.runId)).toEqual(['new-run']);
    resolveOld(snapshot([record({ runId: 'old-run' })]));
    await oldRefresh;
    expect(service.records().map(item => item.runId)).toEqual(['new-run']);
    expect(service.loading()).toBe(false);
  });

  it('keeps loading owned by the newest refresh when an older refresh finishes first', async () => {
    let resolveOld: (value: unknown) => void = () => undefined;
    let resolveNew: (value: unknown) => void = () => undefined;
    exportSnapshot
      .mockImplementationOnce(() => new Promise(resolve => { resolveOld = resolve; }))
      .mockImplementationOnce(() => new Promise(resolve => { resolveNew = resolve; }));
    const service = create();
    const oldRefresh = service.refresh();
    await Promise.resolve();
    const newRefresh = service.refresh();
    expect(service.loading()).toBe(true);
    resolveOld(snapshot([record({ runId: 'old-run' })]));
    await oldRefresh;
    expect(service.loading()).toBe(true);
    resolveNew(snapshot([record({ runId: 'new-run' })]));
    await newRefresh;
    expect(service.records().map(item => item.runId)).toEqual(['new-run']);
    expect(service.loading()).toBe(false);
  });

  it('migrates legacy unconfirmed evidence on open and reports rejected rows without hiding holds', async () => {
    exportSnapshot.mockResolvedValue(snapshot([record({ runId: 'live-run' })]));
    migrateLegacyUnconfirmed.mockResolvedValueOnce({ migrated: 0, skipped: 0, rejected: 1 });
    const service = create();
    await service.refresh();
    expect(migrateLegacyUnconfirmed).toHaveBeenCalledWith('owner-1');
    expect(service.records().map(item => item.runId)).toEqual(['live-run']);
    expect(service.error()).toContain('历史保护记录无法解析');
    expect(service.visible()).toBe(true);
  });

  it('withholds published while the retry queue is pending', async () => {
    exportSnapshot.mockResolvedValue(snapshot([record()]));
    retryItems.set([{ id: 'retry-1' }]);
    const service = create();
    await service.refresh();
    expect(service.settlement()).toBe('pending');
    expect(service.entries()[0].modes).toEqual(['settled']);
  });

  it('withholds published while dead letters or a frozen queue remain', async () => {
    exportSnapshot.mockResolvedValue(snapshot([record()]));
    deadLetters.set([{ id: 'dead-1' }]);
    const service = create();
    await service.refresh();
    expect(service.settlement()).toBe('pending');
    expect(service.entries()[0].modes).toEqual(['settled']);

    deadLetters.set([]);
    queueFrozen.set(true);
    await service.refresh();
    expect(service.settlement()).toBe('unknown');
    expect(service.entries()[0].modes).toEqual(['settled']);
  });

  it('drops settlement evidence when the owner changes while uploads are counted', async () => {
    exportSnapshot.mockImplementation((ownerId: string) => ownerId === 'owner-1'
      ? Promise.resolve(snapshot([record()]))
      : new Promise(() => undefined));
    countPendingUploads.mockImplementationOnce(async () => {
      owner.set('owner-2');
      return 0;
    });
    const service = create();
    await service.refresh();
    expect(service.records()).toEqual([]);
    expect(service.settlement()).toBe('unknown');
  });

  it('does not show a release outcome after the owner changes mid-release', async () => {
    exportSnapshot.mockImplementation((ownerId: string) => ownerId === 'owner-1'
      ? Promise.resolve(snapshot([record()]))
      : new Promise(() => undefined));
    release.mockImplementationOnce(async () => {
      owner.set('owner-2');
      return { kind: 'released', mode: 'published', record: record(),
        server: { kind: 'released', runId: 'run-1', payloadDigest: 'sha256:abc', objectCount: 3,
          releasedAt: '2026-12-13T02:00:00.000Z', mode: 'published' } };
    });
    const service = create();
    await service.refresh();
    await service.release('run-1', 'published');
    expect(service.notice()).toBe('');
    expect(service.records()).toEqual([]);
    expect(service.busyRunId()).toBeNull();
  });

  it('clears a release result when the same owner enters a new auth session', async () => {
    exportSnapshot.mockResolvedValue(snapshot([record()]));
    release.mockImplementationOnce(async () => {
      fence.set('fence-2');
      return { kind: 'released', mode: 'published', record: record(),
        server: { kind: 'released', runId: 'run-1', payloadDigest: 'sha256:abc', objectCount: 3,
          releasedAt: '2026-12-13T02:00:00.000Z', mode: 'published' } };
    });
    const service = create();
    await service.refresh();
    await service.release('run-1', 'published');
    expect(service.notice()).toBe('');
    expect(service.records()).toEqual([]);
    expect(service.busyRunId()).toBeNull();
  });

  it('confirms a durable unknown release through read-back and refreshes', async () => {
    const unknown = record({ phase: 'needs-review', release: { mode: 'published',
      requestedAt: '2026-12-13T01:00:00.000Z', result: 'unknown', releasedAt: null, objectCount: 3 } });
    exportSnapshot.mockResolvedValue(snapshot([unknown]));
    verifyServerRelease.mockResolvedValue({ kind: 'confirmed', record: unknown });
    const service = create();
    await service.refresh();
    expect(service.entries()[0].canVerify).toBe(true);
    await service.verifyServerRelease('run-1');
    expect(verifyServerRelease).toHaveBeenCalledWith('owner-1', 'run-1');
    expect(service.notice()).toBe('已确认保护已释放');
    expect(service.busyRunId()).toBeNull();
  });

  it('keeps the hold when read-back still sees server protection', async () => {
    const unknown = record({ phase: 'needs-review', release: { mode: 'published',
      requestedAt: '2026-12-13T01:00:00.000Z', result: 'unknown', releasedAt: null, objectCount: 3 } });
    exportSnapshot.mockResolvedValue(snapshot([unknown]));
    verifyServerRelease.mockResolvedValue({ kind: 'holding', reason: 'server-still-holding' });
    const service = create();
    await service.refresh();
    await service.verifyServerRelease('run-1');
    expect(service.notice()).toBe('服务端仍保留保护');
  });

  it('retains the record when read-back cannot confirm the release', async () => {
    const unknown = record({ phase: 'needs-review', release: { mode: 'published',
      requestedAt: '2026-12-13T01:00:00.000Z', result: 'unknown', releasedAt: null, objectCount: 3 } });
    exportSnapshot.mockResolvedValue(snapshot([unknown]));
    verifyServerRelease.mockResolvedValue({ kind: 'unconfirmed', reason: 'server-evidence-mismatch' });
    const service = create();
    await service.refresh();
    await service.verifyServerRelease('run-1');
    expect(service.notice()).toBe('仍无法确认释放结果，已保留记录');
  });

  it('never offers read-back for ordinary restorable holds', async () => {
    exportSnapshot.mockResolvedValue(snapshot([record()]));
    const service = create();
    await service.refresh();
    expect(service.entries()[0].canVerify).toBe(false);
    await service.verifyServerRelease('run-1');
    expect(verifyServerRelease).not.toHaveBeenCalled();
    expect(service.notice()).toContain('不可核对');
  });

  it('drops read-back state when the same owner enters a new auth session', async () => {
    const unknown = record({ phase: 'needs-review', release: { mode: 'published',
      requestedAt: '2026-12-13T01:00:00.000Z', result: 'unknown', releasedAt: null, objectCount: 3 } });
    exportSnapshot.mockResolvedValue(snapshot([unknown]));
    verifyServerRelease.mockImplementationOnce(async () => {
      fence.set('fence-2');
      return { kind: 'confirmed', record: unknown };
    });
    const service = create();
    await service.refresh();
    await service.verifyServerRelease('run-1');
    expect(service.records()).toEqual([]);
    expect(service.notice()).toBe('');
    expect(service.busyRunId()).toBeNull();
  });

  it('keeps a read failure visible even when no records were loaded', async () => {
    exportSnapshot.mockRejectedValue(new Error('indexeddb unavailable'));
    const service = create();
    await service.refresh();
    expect(service.records()).toEqual([]);
    expect(service.error()).toBe('附件恢复保护状态读取失败');
    expect(service.visible()).toBe(true);
  });

  it('clears the list without an error when the owner changed mid-read', async () => {
    exportSnapshot.mockRejectedValue(new AttachmentRestoreHoldReconcileIdentityError('identity-changed'));
    const service = create();
    await service.refresh();
    expect(service.records()).toEqual([]);
    expect(service.error()).toBe('');
  });
  it('offers abandoned retry after verify reports holding and routes one retry', async () => {
    const abandoned = record({ phase: 'needs-review', abandonEvidence: 'rollback-complete',
      release: { mode: 'abandoned', requestedAt: '2026-12-13T01:00:00.000Z',
        result: 'unknown', releasedAt: null, objectCount: 3 } });
    exportSnapshot.mockResolvedValue(snapshot([abandoned]));
    verifyServerRelease.mockResolvedValue({ kind: 'holding', reason: 'server-still-holding' });
    retryAbandonedAfterHolding.mockResolvedValue({ kind: 'released', mode: 'abandoned', record: abandoned,
      server: { kind: 'released', runId: 'run-1', payloadDigest: 'sha256:abc', objectCount: 3,
        releasedAt: '2026-12-13T02:00:00.000Z', mode: 'abandoned' } });
    const service = create();
    await service.refresh();
    await service.verifyServerRelease('run-1');
    expect(service.notice()).toBe('服务端仍保留保护，可重试放弃');
    expect(service.entries()[0].canRetryAbandoned).toBe(true);

    await service.retryAbandoned('run-1');
    expect(retryAbandonedAfterHolding).toHaveBeenCalledWith('owner-1', 'run-1');
    expect(service.notice()).toBe('保护已释放');
    expect(service.entries()[0].canRetryAbandoned).toBe(false);
  });

  it('does not expose abandoned retry for a published unknown read-back', async () => {
    const published = record({ phase: 'needs-review',
      release: { mode: 'published', requestedAt: '2026-12-13T01:00:00.000Z',
        result: 'unknown', releasedAt: null, objectCount: 3 } });
    exportSnapshot.mockResolvedValue(snapshot([published]));
    verifyServerRelease.mockResolvedValue({ kind: 'holding', reason: 'server-still-holding' });
    const service = create();
    await service.refresh();
    await service.verifyServerRelease('run-1');
    expect(service.entries()[0].canRetryAbandoned).toBe(false);
    await service.retryAbandoned('run-1');
    expect(retryAbandonedAfterHolding).not.toHaveBeenCalled();
  });

});
