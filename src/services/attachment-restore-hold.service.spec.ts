import { describe, expect, it, vi } from 'vitest';
import { TestBed } from '@angular/core/testing';
import {
  AttachmentRestoreHoldService,
  collectActiveAttachmentTasks,
  planAttachmentRestoreHoldBatches,
  type AttachmentRestoreHoldAbandonEvidence,
  type AttachmentRestoreHoldReadRequest,
  type AttachmentRestoreHoldRequest,
  type AttachmentRestoreHoldTask,
  type AttachmentRestoreHoldTransport,
} from './attachment-restore-hold.service';
import { AuthService } from './auth.service';
import { SyncRpcClientService } from './sync-rpc-client.service';
import type { Attachment } from '../models';

const OWNER = '11111111-1111-4111-8111-111111111111';
const RUN = '22222222-2222-4222-8222-222222222222';
const PROJECT = '33333333-3333-4333-8333-333333333333';
const TASK = '44444444-4444-4444-8444-444444444444';
const DIGEST = 'a'.repeat(64);

function attachment(id: string): Attachment {
  return {
    id, type: 'file', name: id + '.txt', url: 'https://storage.test/' + id,
    storageGeneration: '55555555-5555-4555-8555-555555555555',
    createdAt: '2026-12-08T00:00:00.000Z',
  };
}

function task(id: string, attachments: readonly Attachment[], projectId = PROJECT): AttachmentRestoreHoldTask {
  return { id, projectId, attachments };
}

function objectPath(owner = OWNER, project = PROJECT, taskId = TASK, name = 'a1'): string {
  return owner + '/' + project + '/' + taskId + '/' + name;
}

function held(objects: Array<Record<string, unknown>>, overrides: Record<string, unknown> = {}) {
  return {
    status: 'held', run_id: RUN, payload_digest: DIGEST,
    object_count: objects.length,
    missing_count: objects.filter(item => item['object_present'] === false).length,
    objects,
    ...overrides,
  };
}

function holdObject(path = objectPath(), present = true, overrides: Record<string, unknown> = {}) {
  return { object_path: path, project_id: PROJECT, task_id: TASK, object_present: present, ...overrides };
}

const base: Omit<AttachmentRestoreHoldRequest, 'tasks'> = {
  ownerUserId: OWNER,
  runId: RUN,
  authFence: 'fence-1',
};

function build(
  transport: Partial<AttachmentRestoreHoldTransport> | null,
  overrides: { owner?: string | null; fence?: string } = {},
): AttachmentRestoreHoldService {
  const auth = {
    currentUserId: () => overrides.owner === undefined ? OWNER : overrides.owner,
    captureAuthIdentityFence: () => overrides.fence ?? 'fence-1',
  };
  TestBed.configureTestingModule({
    providers: [
      AttachmentRestoreHoldService,
      { provide: AuthService, useValue: auth },
      { provide: SyncRpcClientService, useValue: {} },
    ],
  });
  const service = TestBed.inject(AttachmentRestoreHoldService);
  if (transport) service.setTransportForTesting({ acquire: vi.fn(), read: vi.fn(), release: vi.fn(), ...transport });
  return service;
}

function readPages(objects: Array<Record<string, unknown>>) {
  return vi.fn(async (request: AttachmentRestoreHoldReadRequest) => {
    const offset = request.cursor === null ? 0 : Number(request.cursor);
    const page = objects.slice(offset, offset + request.pageSize);
    const nextOffset = offset + page.length;
    const hasMore = nextOffset < objects.length;
    return {
      status: 'holding', run_id: RUN, payload_digest: DIGEST,
      object_count: objects.length,
      missing_count: objects.filter(item => item['object_present'] === false).length,
      objects: page,
      has_more: hasMore,
      next_cursor: hasMore ? String(nextOffset) : null,
    };
  });
}

function objectsForTask(taskId: string, count: number): Array<Record<string, unknown>> {
  return Array.from({ length: count }, (_, index) => ({
    object_path: objectPath(OWNER, PROJECT, taskId, 'file' + index),
    project_id: PROJECT,
    task_id: taskId,
    object_present: true,
  }));
}

describe('AttachmentRestoreHoldService', () => {
  it('does not call a transport when there are no active attachments', async () => {
    const acquire = vi.fn();
    const service = build({ acquire });
    await expect(service.acquire({ ...base, tasks: [task(TASK, [])] }))
      .resolves.toEqual({ kind: 'not-required' });
    await expect(service.acquire({ ...base, tasks: [] }))
      .resolves.toEqual({ kind: 'not-required' });
    expect(acquire).not.toHaveBeenCalled();
  });

  it('keeps tasks intact and ignores empty tasks in collection', () => {
    const collected = collectActiveAttachmentTasks([
      task(TASK, [attachment('a1'), attachment('a2')]),
      task('66666666-6666-4666-8666-666666666666', []),
    ]);
    expect(collected).toEqual([task(TASK, [attachment('a1'), attachment('a2')])]);
  });

  it('keeps whole tasks together in a batch', () => {
    const tasks = [
      task(TASK, [attachment('a1')]),
      task('77777777-7777-4777-8777-777777777777', [attachment('b1')]),
    ];
    expect(planAttachmentRestoreHoldBatches(tasks, 2).map(batch => batch.map(item => item.id)))
      .toEqual([[TASK, '77777777-7777-4777-8777-777777777777']]);
  });

  it('splits batches before the server object path cap', () => {
    const bulk = (prefix: string) => Array.from({ length: 20 }, (_, i) => attachment(prefix + i));
    const tasks = [
      task(TASK, bulk('a')),
      task('77777777-7777-4777-8777-777777777777', bulk('b')),
      task('88888888-8888-4888-8888-888888888888', bulk('c')),
    ];
    expect(planAttachmentRestoreHoldBatches(tasks, 25).map(batch => batch.map(item => item.id)))
      .toEqual([[TASK, '77777777-7777-4777-8777-777777777777'], ['88888888-8888-4888-8888-888888888888']]);
  });

  it('does not charge attachments the server skips as deleted', () => {
    const attachments = [
      ...Array.from({ length: 40 }, (_, i) => attachment('live' + i)),
      ...Array.from({ length: 20 }, (_, i) => ({ ...attachment('gone' + i), deletedAt: '2026-12-08T00:00:00.000Z' })),
    ];
    expect(planAttachmentRestoreHoldBatches([task(TASK, attachments)], 25).map(batch => batch.length))
      .toEqual([1]);
  });

  it('rejects a single task that cannot fit the server object path cap', () => {
    const tasks = [task(TASK, Array.from({ length: 51 }, (_, i) => attachment('a' + i)))];
    expect(() => planAttachmentRestoreHoldBatches(tasks, 25)).toThrow(/object path limit/);
  });

  it('rejects a batch size above the server task limit', () => {
    expect(() => planAttachmentRestoreHoldBatches([], 101)).toThrow(/server task limit/);
  });

  it('accepts an exact held response with bound paths and matching counts', async () => {
    const service = build({
      acquire: vi.fn().mockResolvedValue(held([holdObject()])),
      read: vi.fn().mockResolvedValue({
        status: 'holding', run_id: RUN, payload_digest: DIGEST, object_count: 1, missing_count: 0,
        objects: [holdObject()], has_more: false, next_cursor: null,
      }),
    });
    const result = await service.acquire({ ...base, tasks: [task(TASK, [attachment('a1')])] });
    expect(result.kind).toBe('held');
    expect(result.kind === 'held' && result.objects[0]?.objectPath).toBe(objectPath());
  });

  it('treats acquire not-required on an active request as unknown', async () => {
    const service = build({ acquire: vi.fn().mockResolvedValue({ status: 'not-required' }) });
    const result = await service.acquire({ ...base, tasks: [task(TASK, [attachment('a1')])] });
    expect(result).toEqual({ kind: 'unknown', reason: 'unexpected-not-required' });
  });

  it('rejects an object path whose owner segment is foreign', async () => {
    const service = build({
      acquire: vi.fn().mockResolvedValue(held([holdObject(objectPath('99999999-9999-4999-8999-999999999999'))])),
    });
    const result = await service.acquire({ ...base, tasks: [task(TASK, [attachment('a1')])] });
    expect(result.kind).toBe('unknown');
  });

  it('rejects missing_count that disagrees with object_present=false', async () => {
    const service = build({
      acquire: vi.fn().mockResolvedValue(held([holdObject(undefined, false)], { missing_count: 0 })),
    });
    const result = await service.acquire({ ...base, tasks: [task(TASK, [attachment('a1')])] });
    expect(result).toEqual({ kind: 'unknown', reason: 'missing-count-mismatch' });
  });

  it('treats transport rejection as unknown, never held', async () => {
    const service = build({ acquire: vi.fn().mockRejectedValue(new Error('offline')) });
    await expect(service.acquire({ ...base, tasks: [task(TASK, [attachment('a1')])] }))
      .resolves.toEqual({ kind: 'unknown', reason: 'transport-failed' });
  });

  it('fails closed when the auth fence drifts before dispatch', async () => {
    const acquire = vi.fn();
    const drift = build({ acquire }, { fence: 'fence-2' });
    await expect(drift.acquire({ ...base, tasks: [task(TASK, [attachment('a1')])] }))
      .rejects.toThrow(/identity changed/);
    expect(acquire).not.toHaveBeenCalled();
  });

  it('rejects an over-reported missing_count even when every object is present', async () => {
    // Whole-run reply: 1 object, present=true, yet the server claims 1 missing.
    const service = build({
      acquire: vi.fn().mockResolvedValue(held([holdObject(undefined, true)], { missing_count: 1 })),
    });
    const result = await service.acquire({ ...base, tasks: [task(TASK, [attachment('a1')])] });
    expect(result).toEqual({ kind: 'unknown', reason: 'missing-count-mismatch' });
  });

  it('rejects a final read whose false count disagrees with missing_count', async () => {
    const service = build({
      acquire: vi.fn().mockResolvedValue(held([holdObject(undefined, true)])),
      read: vi.fn().mockResolvedValue({
        status: 'holding', run_id: RUN, payload_digest: DIGEST, object_count: 1, missing_count: 1,
        objects: [holdObject(undefined, true)], has_more: false, next_cursor: null,
      }),
    });
    const result = await service.acquire({ ...base, tasks: [task(TASK, [attachment('a1')])] });
    expect(result).toEqual({ kind: 'unknown', reason: 'read-missing-count-mismatch' });
  });
  it('admits objects held by an earlier batch of the same run', async () => {
    const TASK_B = '88888888-8888-4888-8888-888888888888';
    const batchA = [task(TASK, [attachment('a1')])];
    const batchB = [task(TASK_B, [attachment('b1')])];
    const heldTaskA = { id: TASK, projectId: PROJECT, attachments: [attachment('a1')] };
    const heldObjectA = holdObject(objectPath(OWNER, PROJECT, TASK, 'a1'));
    const heldObjectB = holdObject(objectPath(OWNER, PROJECT, TASK_B, 'b1'), true, { task_id: TASK_B });

    // Batch B's acquire reply is the whole run: both objects, count 2.
    const acquire = vi.fn(async () => held([heldObjectA, heldObjectB]));
    const read = vi.fn(async () => ({
      status: 'holding', run_id: RUN, payload_digest: DIGEST, object_count: 2, missing_count: 0,
      objects: [heldObjectA, heldObjectB], has_more: false, next_cursor: null,
    }));
    const service = build({ acquire, read });

    const result = await service.acquire({ ...base, tasks: batchB }, [heldTaskA]);
    expect(result.kind).toBe('held');
    expect(result.kind === 'held' && result.objectCount).toBe(2);
    expect(read).toHaveBeenCalledTimes(1);
  });
  it('requires owner, run and fence before contacting transport', async () => {
    const acquire = vi.fn();
    const service = build({ acquire });
    await expect(service.acquire({ ...base, ownerUserId: '', tasks: [task(TASK, [attachment('a1')])] }))
      .rejects.toThrow(/requires owner/);
    expect(acquire).not.toHaveBeenCalled();
  });

  it('acquires every batch but reads the cumulative run only once', async () => {
    const TASK_B = '77777777-7777-4777-8777-777777777777';
    const TASK_C = '88888888-8888-4888-8888-888888888888';
    const objectsA = objectsForTask(TASK, 40);
    const objectsB = objectsForTask(TASK_B, 40);
    const objectsC = objectsForTask(TASK_C, 40);
    let acquireCalls = 0;
    const acquire = vi.fn(async () => {
      acquireCalls += 1;
      return held([objectsA, objectsB, objectsC].slice(0, acquireCalls).flat());
    });
    const read = readPages([...objectsA, ...objectsB, ...objectsC]);
    const service = build({ acquire, read });
    const result = await service.acquireBatchedRun({
      ...base,
      tasks: [
        task(TASK, Array.from({ length: 40 }, (_, i) => attachment('a' + i))),
        task(TASK_B, Array.from({ length: 40 }, (_, i) => attachment('b' + i))),
        task(TASK_C, Array.from({ length: 40 }, (_, i) => attachment('c' + i))),
      ],
    }, 25);

    expect(result.kind).toBe('held');
    if (result.kind === 'held') {
      expect(result.objectCount).toBe(120);
      expect(result.missingCount).toBe(0);
      expect(result.batchCount).toBe(3);
      expect(result.readPageCount).toBe(2);
    }
    expect(acquire).toHaveBeenCalledTimes(3);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('fails closed with run evidence when a later batch is rejected', async () => {
    const TASK_B = '77777777-7777-4777-8777-777777777777';
    const objectsA = objectsForTask(TASK, 40);
    let acquireCalls = 0;
    const acquire = vi.fn(async () => {
      acquireCalls += 1;
      return acquireCalls === 1
        ? held(objectsA)
        : { status: 'retired', run_id: RUN };
    });
    const read = vi.fn();
    const service = build({ acquire, read });
    const result = await service.acquireBatchedRun({
      ...base,
      tasks: [
        task(TASK, Array.from({ length: 40 }, (_, i) => attachment('a' + i))),
        task(TASK_B, Array.from({ length: 40 }, (_, i) => attachment('b' + i))),
      ],
    }, 25);

    expect(result).toEqual({
      kind: 'unknown', reason: 'server-retired', runId: RUN,
      completedBatches: 1, totalBatches: 2, failedBatchIndex: 1,
    });
    expect(read).not.toHaveBeenCalled();
  });

  it('fails closed with run evidence when the final readback mismatches', async () => {
    const acquire = vi.fn().mockResolvedValue(held([holdObject()]));
    const read = vi.fn().mockResolvedValue({
      status: 'holding', run_id: RUN, payload_digest: DIGEST,
      object_count: 1, missing_count: 1,
      objects: [holdObject(undefined, true)], has_more: false, next_cursor: null,
    });
    const service = build({ acquire, read });
    const result = await service.acquireBatchedRun({ ...base, tasks: [task(TASK, [attachment('a1')])] });

    expect(result).toEqual({
      kind: 'unknown', reason: 'read-missing-count-mismatch', runId: RUN,
      completedBatches: 1, totalBatches: 1, failedBatchIndex: null,
    });
  });

  it('does not contact transport for a batched run without active attachments', async () => {
    const acquire = vi.fn();
    const service = build({ acquire });
    await expect(service.acquireBatchedRun({ ...base, tasks: [task(TASK, [])] }))
      .resolves.toEqual({ kind: 'not-required' });
    expect(acquire).not.toHaveBeenCalled();
  });

  it('reports an unplannable task set instead of starting a partial run', async () => {
    const acquire = vi.fn();
    const service = build({ acquire });
    const result = await service.acquireBatchedRun({
      ...base,
      tasks: [task(TASK, Array.from({ length: 51 }, (_, i) => attachment('a' + i)))],
    });
    expect(result).toEqual({
      kind: 'unknown', reason: 'invalid-batch-plan', runId: RUN,
      completedBatches: 0, totalBatches: 0, failedBatchIndex: null,
    });
    expect(acquire).not.toHaveBeenCalled();
  });

  it('stops after a per-request timeout without acquiring later batches', async () => {
    const TASK_B = '77777777-7777-4777-8777-777777777777';
    const TASK_C = '88888888-8888-4888-8888-888888888888';
    const objectsA = objectsForTask(TASK, 40);
    let calls = 0;
    const acquire = vi.fn(async () => {
      calls += 1;
      if (calls === 1) return held(objectsA);
      return new Promise<never>(() => undefined);
    });
    const read = vi.fn();
    const service = build({ acquire, read });

    const result = await service.acquireBatchedRun({
      ...base,
      tasks: [
        task(TASK, Array.from({ length: 40 }, (_, i) => attachment('a' + i))),
        task(TASK_B, Array.from({ length: 40 }, (_, i) => attachment('b' + i))),
        task(TASK_C, Array.from({ length: 40 }, (_, i) => attachment('c' + i))),
      ],
    }, 25, { requestTimeoutMs: 10 });

    expect(result).toEqual({
      kind: 'unknown', reason: 'request-timeout', runId: RUN,
      completedBatches: 1, totalBatches: 3, failedBatchIndex: 1,
    });
    expect(acquire).toHaveBeenCalledTimes(2);
    expect(read).not.toHaveBeenCalled();
  });

  it('rejects an invalid per-request timeout before contacting transport', async () => {
    const acquire = vi.fn();
    const service = build({ acquire });
    const result = await service.acquireBatchedRun(
      { ...base, tasks: [task(TASK, [attachment('a1')])] },
      25,
      { requestTimeoutMs: 0 },
    );

    expect(result).toEqual({
      kind: 'unknown', reason: 'invalid-request-timeout', runId: RUN,
      completedBatches: 0, totalBatches: 0, failedBatchIndex: null,
    });
    expect(acquire).not.toHaveBeenCalled();
  });
});

function releasedEvidence(overrides: Record<string, unknown> = {}) {
  return {
    status: 'released', run_id: RUN, payload_digest: DIGEST,
    object_count: 1, missing_count: 0,
    objects: [holdObject()],
    has_more: false, next_cursor: null,
    released_at: '2026-12-13T00:00:00+00:00', released_reason: 'published',
    released_by: OWNER,
    ...overrides,
  };
}

function abandonEvidence(overrides: Partial<AttachmentRestoreHoldAbandonEvidence> = {}): AttachmentRestoreHoldAbandonEvidence {
  return { kind: 'rollback-complete', ownerUserId: OWNER, runId: RUN, payloadDigest: DIGEST, ...overrides };
}

function holdingEvidence(digest = DIGEST, overrides: Record<string, unknown> = {}) {
  return {
    status: 'holding', run_id: RUN, payload_digest: digest,
    object_count: 1, missing_count: 0,
    objects: [holdObject()],
    has_more: false, next_cursor: null,
    released_at: null, released_reason: null, released_by: null,
    ...overrides,
  };
}

describe('AttachmentRestoreHoldService release', () => {
  const releaseBase = { ...base, expectedDigest: DIGEST };

  it('releases with the pinned digest and mode and returns server evidence', async () => {
    const release = vi.fn(async () => ({
      status: 'released', run_id: RUN, payload_digest: DIGEST, object_count: 1,
      released_at: '2026-12-13T00:00:00+00:00', mode: 'published', released_by: OWNER,
    }));
    const service = build({ release });

    const result = await service.releasePublished(releaseBase);

    expect(release).toHaveBeenCalledWith({ ...releaseBase, mode: 'published' });
    expect(result).toEqual({
      kind: 'released', runId: RUN, payloadDigest: DIGEST, objectCount: 1,
      releasedAt: '2026-12-13T00:00:00+00:00', mode: 'published',
    });
  });

  it('accepts already-released as success but keeps the original mode and timestamp', async () => {
    const release = vi.fn(async () => ({
      status: 'already-released', run_id: RUN, payload_digest: DIGEST, object_count: 1,
      released_at: '2026-12-12T00:00:00+00:00', mode: 'abandoned', released_by: OWNER,
    }));
    const service = build({ release });

    await expect(service.releaseAbandoned({ ...releaseBase, evidence: abandonEvidence() })).resolves.toEqual({
      kind: 'already-released', runId: RUN, payloadDigest: DIGEST, objectCount: 1,
      releasedAt: '2026-12-12T00:00:00+00:00', mode: 'abandoned',
    });
  });

  it('rejects a release response whose digest is not the CAS basis', async () => {
    const release = vi.fn(async () => ({
      status: 'released', run_id: RUN, payload_digest: 'b'.repeat(64), object_count: 1,
      released_at: '2026-12-13T00:00:00+00:00', mode: 'published',
    }));
    const service = build({ release });

    await expect(service.releasePublished(releaseBase)).resolves.toEqual({
      kind: 'unknown', runId: RUN, reason: 'release-digest-mismatch', mayHaveCommitted: false,
    });
  });

  it('returns bounded unreferenced evidence for not-ready without claiming release', async () => {
    const sample = [objectPath(OWNER, PROJECT, TASK, 'a1'), objectPath(OWNER, PROJECT, TASK, 'a2')];
    const release = vi.fn(async () => ({
      status: 'not-ready', run_id: RUN, reason: 'unreferenced_hold_paths',
      unreferenced_count: 2, unreferenced_paths: sample,
    }));
    const service = build({ release });

    await expect(service.releasePublished(releaseBase)).resolves.toEqual({
      kind: 'not-ready', runId: RUN, reason: 'unreferenced_hold_paths',
      unreferencedCount: 2, samplePaths: sample, activeCount: null, deletedCount: null,
    });
  });

  it('rejects not-ready evidence whose paths escape the owner prefix', async () => {
    const release = vi.fn(async () => ({
      status: 'not-ready', run_id: RUN, reason: 'unreferenced_hold_paths',
      unreferenced_count: 1, unreferenced_paths: ['ffffffff-ffff-4fff-8fff-ffffffffffff/x/y/z'],
    }));
    const service = build({ release });

    await expect(service.releasePublished(releaseBase)).resolves.toEqual({
      kind: 'unknown', runId: RUN, reason: 'invalid-unreferenced-path', mayHaveCommitted: false,
    });
  });

  it('returns stale unchanged and never re-releases a newer hold set', async () => {
    const changed = 'b'.repeat(64);
    const release = vi.fn(async () => ({
      status: 'stale', run_id: RUN, reason: 'digest_mismatch',
      payload_digest: changed, expected_digest: DIGEST,
    }));
    // A concurrent append changed the cumulative digest. Adopting it here would
    // release paths this caller never reviewed, so stale must stay a caller
    // decision with no automatic second release.
    const read = vi.fn(async () => holdingEvidence(changed));
    const service = build({ release, read });

    await expect(service.releasePublished(releaseBase)).resolves.toEqual({
      kind: 'stale', runId: RUN, reason: 'digest_mismatch',
      payloadDigest: changed, expectedDigest: DIGEST,
    });
    expect(release).toHaveBeenCalledTimes(1);
    expect(release).toHaveBeenCalledWith({ ...releaseBase, mode: 'published' });
    expect(read).not.toHaveBeenCalled();
  });

  it('keeps an abandoned stale untouched so a rollback cannot release appended paths', async () => {
    const changed = 'b'.repeat(64);
    const release = vi.fn(async () => ({
      status: 'stale', run_id: RUN, reason: 'digest_mismatch',
      payload_digest: changed, expected_digest: DIGEST,
    }));
    const read = vi.fn(async () => holdingEvidence(changed));
    const service = build({ release, read });

    await expect(service.releaseAbandoned({ ...releaseBase, evidence: abandonEvidence() })).resolves.toEqual({
      kind: 'stale', runId: RUN, reason: 'digest_mismatch',
      payloadDigest: changed, expectedDigest: DIGEST,
    });
    expect(release).toHaveBeenCalledTimes(1);
    expect(read).not.toHaveBeenCalled();
  });

  it('refuses abandoned release without caller-proven rollback evidence', async () => {
    const release = vi.fn();
    const service = build({ release });
    const withoutEvidence = { ...releaseBase, mode: 'abandoned' } as unknown as Parameters<AttachmentRestoreHoldService['release']>[0];

    await expect(service.release(withoutEvidence)).resolves.toEqual({
      kind: 'unknown', runId: RUN, reason: 'abandoned-evidence-required', mayHaveCommitted: false,
    });
    expect(release).not.toHaveBeenCalled();
  });

  it('refuses abandoned evidence bound to another owner, run, digest or kind', async () => {
    const release = vi.fn();
    const service = build({ release });
    const cases = [
      abandonEvidence({ ownerUserId: '99999999-9999-4999-8999-999999999999' }),
      abandonEvidence({ runId: '88888888-8888-4888-8888-888888888888' }),
      abandonEvidence({ payloadDigest: 'b'.repeat(64) }),
      abandonEvidence({ kind: 'assumed' as never }),
    ];
    for (const evidence of cases) {
      await expect(service.releaseAbandoned({ ...releaseBase, evidence })).resolves.toEqual({
        kind: 'unknown', runId: RUN, reason: 'abandoned-evidence-mismatch', mayHaveCommitted: false,
      });
    }
    expect(release).not.toHaveBeenCalled();
  });

  it('dispatches abandoned only with matching rollback evidence', async () => {
    const release = vi.fn(async () => ({
      status: 'released', run_id: RUN, payload_digest: DIGEST, object_count: 1,
      released_at: '2026-12-13T00:00:00+00:00', mode: 'abandoned',
    }));
    const service = build({ release });

    await expect(service.releaseAbandoned({ ...releaseBase, evidence: abandonEvidence() })).resolves.toEqual({
      kind: 'released', runId: RUN, payloadDigest: DIGEST, objectCount: 1,
      releasedAt: '2026-12-13T00:00:00+00:00', mode: 'abandoned',
    });
    expect(release).toHaveBeenCalledWith({ ...releaseBase, mode: 'abandoned' });
  });

  it('turns a transport failure into already-released only when evidence proves it', async () => {
    const release = vi.fn(async () => { throw new Error('network down'); });
    const read = vi.fn(async () => releasedEvidence());
    const service = build({ release, read });

    await expect(service.releasePublished(releaseBase)).resolves.toEqual({
      kind: 'already-released', runId: RUN, payloadDigest: DIGEST, objectCount: 1,
      releasedAt: '2026-12-13T00:00:00+00:00', mode: 'published',
    });
  });

  it('does not accept a transport-failure release under a different mode', async () => {
    const release = vi.fn(async () => { throw new Error('timeout'); });
    const read = vi.fn(async () => releasedEvidence({ released_reason: 'abandoned' }));
    const service = build({ release, read });

    await expect(service.releasePublished(releaseBase)).resolves.toEqual({
      kind: 'unknown', runId: RUN, reason: 'transport-failed-release-mode-mismatch', mayHaveCommitted: true,
    });
  });

  it('keeps a transport failure unknown and may-have-committed while evidence is holding', async () => {
    const release = vi.fn(async () => { throw new Error('timeout'); });
    const read = vi.fn(async () => holdingEvidence());
    const service = build({ release, read });

    await expect(service.releasePublished(releaseBase)).resolves.toEqual({
      kind: 'unknown', runId: RUN, reason: 'transport-failed-still-holding', mayHaveCommitted: true,
    });
  });

  it('reads released run evidence as a receipt', async () => {
    const service = build({ release: vi.fn(), read: vi.fn(async () => releasedEvidence()) });
    await expect(service.readRunEvidence({ ownerUserId: OWNER, runId: RUN, authFence: 'fence-1' }))
      .resolves.toMatchObject({ kind: 'evidence', state: 'released', releasedReason: 'published', payloadDigest: DIGEST });
  });

  it('rejects a released row without a valid receipt', async () => {
    const service = build({ release: vi.fn(), read: vi.fn(async () => releasedEvidence({ released_at: null })) });
    await expect(service.readRunEvidence({ ownerUserId: OWNER, runId: RUN, authFence: 'fence-1' }))
      .resolves.toEqual({ kind: 'unknown', reason: 'invalid-released-at' });
  });

  it('reports a missing run without inventing state', async () => {
    const service = build({ release: vi.fn(), read: vi.fn(async () => ({ status: 'missing', run_id: RUN })) });
    await expect(service.readRunEvidence({ ownerUserId: OWNER, runId: RUN, authFence: 'fence-1' }))
      .resolves.toEqual({ kind: 'missing' });
  });

  it('reports unauthorized evidence without inventing state', async () => {
    const service = build({ release: vi.fn(), read: vi.fn(async () => ({ status: 'unauthorized', run_id: RUN, reason: 'restore_run_owner_mismatch' })) });
    await expect(service.readRunEvidence({ ownerUserId: OWNER, runId: RUN, authFence: 'fence-1' }))
      .resolves.toEqual({ kind: 'unauthorized', reason: 'restore_run_owner_mismatch' });
  });

  it('refuses to release when the auth fence changed before dispatch', async () => {
    const release = vi.fn();
    const service = build({ release }, { fence: 'fence-2' });

    await expect(service.releasePublished(releaseBase)).rejects.toThrow(/identity changed/);
    expect(release).not.toHaveBeenCalled();
  });

  it('releases settled with tombstone proof and returns the settled receipt', async () => {
    const release = vi.fn(async () => ({
      status: 'released', run_id: RUN, payload_digest: DIGEST, object_count: 2,
      released_at: '2026-12-13T00:00:00+00:00', mode: 'settled', released_by: OWNER,
    }));
    const service = build({ release });

    await expect(service.releaseSettled(releaseBase)).resolves.toEqual({
      kind: 'released', runId: RUN, payloadDigest: DIGEST, objectCount: 2,
      releasedAt: '2026-12-13T00:00:00+00:00', mode: 'settled',
    });
    expect(release).toHaveBeenCalledWith({ ...releaseBase, mode: 'settled' });
  });

  it('keeps the stored settled mode when the run was already released', async () => {
    const release = vi.fn(async () => ({
      status: 'already-released', run_id: RUN, payload_digest: DIGEST, object_count: 1,
      released_at: '2026-12-12T00:00:00+00:00', mode: 'settled', released_by: OWNER,
    }));
    const service = build({ release });

    await expect(service.releaseSettled(releaseBase)).resolves.toEqual({
      kind: 'already-released', runId: RUN, payloadDigest: DIGEST, objectCount: 1,
      releasedAt: '2026-12-12T00:00:00+00:00', mode: 'settled',
    });
  });

  it('returns settled classification and counts when a held path has no retained reference', async () => {
    const sample = [objectPath(OWNER, PROJECT, TASK, 'a1')];
    const release = vi.fn(async () => ({
      status: 'not-ready', run_id: RUN, reason: 'unreferenced_hold_paths',
      active_count: 1, deleted_count: 1, unreferenced_count: 1, unreferenced_paths: sample,
    }));
    const service = build({ release });

    await expect(service.releaseSettled(releaseBase)).resolves.toEqual({
      kind: 'not-ready', runId: RUN, reason: 'unreferenced_hold_paths',
      unreferencedCount: 1, samplePaths: sample, activeCount: 1, deletedCount: 1,
    });
  });

  it('keeps a settled request holding when the run has no deleted reference', async () => {
    const release = vi.fn(async () => ({
      status: 'not-ready', run_id: RUN, reason: 'no_deleted_reference',
      active_count: 2, deleted_count: 0, unreferenced_count: 0,
    }));
    const service = build({ release });

    await expect(service.releaseSettled(releaseBase)).resolves.toEqual({
      kind: 'not-ready', runId: RUN, reason: 'no_deleted_reference',
      unreferencedCount: 0, samplePaths: [], activeCount: 2, deletedCount: 0,
    });
  });

  it('does not accept a settled-only classification for a published request', async () => {
    const release = vi.fn(async () => ({
      status: 'not-ready', run_id: RUN, reason: 'no_deleted_reference',
      active_count: 1, deleted_count: 0, unreferenced_count: 0,
    }));
    const service = build({ release });

    await expect(service.releasePublished(releaseBase)).resolves.toEqual({
      kind: 'unknown', runId: RUN, reason: 'not-ready-reason-mode-mismatch', mayHaveCommitted: false,
    });
  });

  it('rejects settled not-ready counts that disagree with the reason', async () => {
    const release = vi.fn(async () => ({
      status: 'not-ready', run_id: RUN, reason: 'no_deleted_reference',
      active_count: 1, deleted_count: 1, unreferenced_count: 0,
    }));
    const service = build({ release });

    await expect(service.releaseSettled(releaseBase)).resolves.toEqual({
      kind: 'unknown', runId: RUN, reason: 'invalid-no-deleted-reference', mayHaveCommitted: false,
    });
  });

  it.each([
    ['negative active count', { active_count: -1, deleted_count: 1, unreferenced_count: 1 }],
    ['half-present counts', { active_count: 1, unreferenced_count: 1 }],
    ['fractional deleted count', { active_count: 1, deleted_count: 1.5, unreferenced_count: 1 }],
  ])('rejects malformed or half-present settled counts (%s) instead of treating them as zero', async (_label, counts) => {
    const sample = [objectPath(OWNER, PROJECT, TASK, 'a1')];
    const release = vi.fn(async () => ({
      status: 'not-ready', run_id: RUN, reason: 'unreferenced_hold_paths',
      unreferenced_paths: sample, ...counts,
    }));
    const service = build({ release });
    await expect(service.releaseSettled(releaseBase)).resolves.toEqual({
      kind: 'unknown', runId: RUN, reason: 'invalid-not-ready-counts', mayHaveCommitted: false,
    });
  });

  it('returns a settled stale unchanged without adopting the newer digest', async () => {
    const changed = 'b'.repeat(64);
    const release = vi.fn(async () => ({
      status: 'stale', run_id: RUN, reason: 'digest_mismatch',
      payload_digest: changed, expected_digest: DIGEST,
    }));
    const read = vi.fn(async () => holdingEvidence(changed));
    const service = build({ release, read });

    await expect(service.releaseSettled(releaseBase)).resolves.toEqual({
      kind: 'stale', runId: RUN, reason: 'digest_mismatch', payloadDigest: changed, expectedDigest: DIGEST,
    });
    expect(release).toHaveBeenCalledTimes(1);
    expect(release).toHaveBeenCalledWith({ ...releaseBase, mode: 'settled' });
    expect(read).not.toHaveBeenCalled();
  });

  it('recovers a lost settled response only from matching released evidence', async () => {
    const release = vi.fn(async () => { throw new Error('network down'); });
    const read = vi.fn(async () => releasedEvidence({ released_reason: 'settled' }));
    const service = build({ release, read });

    await expect(service.releaseSettled(releaseBase)).resolves.toEqual({
      kind: 'already-released', runId: RUN, payloadDigest: DIGEST, objectCount: 1,
      releasedAt: '2026-12-13T00:00:00+00:00', mode: 'settled',
    });
  });

  it('reads a settled released run as a receipt', async () => {
    const service = build({ release: vi.fn(), read: vi.fn(async () => releasedEvidence({ released_reason: 'settled' })) });

    await expect(service.readRunEvidence({ ownerUserId: OWNER, runId: RUN, authFence: 'fence-1' }))
      .resolves.toMatchObject({ kind: 'evidence', state: 'released', releasedReason: 'settled' });
  });  it('rejects an invalid digest or mode before dispatch', async () => {
    const release = vi.fn();
    const service = build({ release });

    await expect(service.releasePublished({ ...releaseBase, expectedDigest: 'nope' })).resolves.toEqual({
      kind: 'unknown', runId: RUN, reason: 'invalid-digest', mayHaveCommitted: false,
    });
    expect(release).not.toHaveBeenCalled();
  });
});
