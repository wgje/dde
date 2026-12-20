import { Injector } from '@angular/core';
import { createStore, get, set } from 'idb-keyval';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AttachmentCleanupOutboxService,
  type AttachmentCleanupStorageClient,
  type PendingAttachmentCleanupRecord,
} from './attachment-cleanup-outbox.service';

const OWNER = 'user-a';
const cleanupStore = createStore(
  'nanoflow-attachment-cleanup-outbox',
  'pending-cleanups',
);

function storageKey(path: string, operationId: string, ownerUserId = OWNER): string {
  return `v2:${JSON.stringify([ownerUserId, path, operationId])}`;
}

function recordAt(
  path: string,
  operationId: string,
  bucketName?: unknown,
): PendingAttachmentCleanupRecord {
  return {
    ownerUserId: OWNER,
    path,
    operationId,
    ...(bucketName === undefined ? {} : { bucketName }),
    sequence: 73,
    createdAt: '2026-12-08T00:00:00.000Z',
    updatedAt: '2026-12-08T00:00:00.000Z',
    attemptCount: 0,
  } as unknown as PendingAttachmentCleanupRecord;
}

async function seed(record: PendingAttachmentCleanupRecord): Promise<void> {
  await set(storageKey(record.path, record.operationId), record, cleanupStore);
}

async function read(record: PendingAttachmentCleanupRecord): Promise<unknown> {
  return get(storageKey(record.path, record.operationId), cleanupStore);
}

function createClient() {
  const removes = new Map<string, ReturnType<typeof vi.fn>>();
  const from = vi.fn((bucketName: string) => {
    let remove = removes.get(bucketName);
    if (!remove) {
      remove = vi.fn().mockResolvedValue({ data: [], error: null });
      removes.set(bucketName, remove);
    }
    return { remove };
  });
  const rpc = vi.fn(async (
    _name: string,
    args: {
      p_owner_id: string;
      p_objects: Array<{ object_path: string; operation_id: string }>;
      p_reason: string;
    },
  ) => ({
    data: {
      status: 'retired',
      ownerId: args.p_owner_id,
      objects: args.p_objects.map(row => ({
        path: row.object_path,
        operationId: row.operation_id,
        status: 'retired',
      })),
    },
    error: null,
  }));
  return {
    client: { rpc, storage: { from } } as unknown as AttachmentCleanupStorageClient,
    from,
    rpc,
    removes,
    removeFor: (bucketName: string) => removes.get(bucketName),
  };
}

function createService(): AttachmentCleanupOutboxService {
  return Injector.create({
    providers: [AttachmentCleanupOutboxService],
  }).get(AttachmentCleanupOutboxService);
}

describe('AttachmentCleanupOutboxService bucket safety', () => {
  let service: AttachmentCleanupOutboxService;

  beforeEach(async () => {
    localStorage.clear();
    service = createService();
    await service.clearPendingCleanupsForTests();
  });

  afterEach(async () => {
    await service.clearPendingCleanupsForTests();
    service.ngOnDestroy();
    localStorage.clear();
  });

  it('rejects explicit non-attachments, empty, or malformed buckets before writing anything', async () => {
    const path = 'user-a/project/task/rejected.png';

    for (const bucketName of ['archive', '', 42]) {
      await expect(service.enqueuePaths([path], {
        ownerUserId: OWNER,
        operationId: 'rejected-operation',
        bucketName: bucketName as string,
      })).rejects.toThrow('Attachment cleanup outbox supports only the attachments bucket');
    }

    expect(await service.listPendingCleanups(OWNER)).toEqual([]);
    expect(await get(storageKey(path, 'rejected-operation'), cleanupStore)).toBeUndefined();
    expect(localStorage.getItem('nanoflow.attachment-cleanup-outbox.v2.cleanup-sequence')).toBeNull();
  });

  it('rejects a safe enqueue over an existing unsupported record and preserves its bytes', async () => {
    const path = 'user-a/project/task/unsupported.png';
    const original = recordAt(path, 'unsupported-operation', 'archive');
    await seed(original);

    await expect(service.enqueuePaths([path], {
      ownerUserId: OWNER,
      operationId: 'unsupported-operation',
      bucketName: 'attachments',
    })).rejects.toThrow('Attachment cleanup outbox supports only the attachments bucket');

    expect(await read(original)).toEqual(original);
    expect(await service.listPendingCleanups(OWNER)).toEqual([original]);
  });

  it('rejects an unsupported request instead of returning an existing safe record', async () => {
    const path = 'user-a/project/task/safe.png';
    await service.enqueuePaths([path], {
      ownerUserId: OWNER,
      operationId: 'safe-operation',
      bucketName: 'attachments',
    });
    const safeBefore = await get(storageKey(path, 'safe-operation'), cleanupStore);

    await expect(service.enqueuePaths([path], {
      ownerUserId: OWNER,
      operationId: 'safe-operation',
      bucketName: 'archive',
    })).rejects.toThrow('Attachment cleanup outbox supports only the attachments bucket');

    expect(await get(storageKey(path, 'safe-operation'), cleanupStore)).toEqual(safeBefore);
  });

  it('keeps persisted unsupported and malformed bucket records observable without changing their bytes', async () => {
    const unsupported = recordAt('user-a/project/task/archive.png', 'archive-operation', 'archive');
    const malformed = recordAt('user-a/project/task/malformed.png', 'malformed-operation', 42);
    await seed(unsupported);
    await seed(malformed);

    expect(await service.listPendingCleanups(OWNER)).toEqual(
      expect.arrayContaining([unsupported, malformed]),
    );
    const snapshot = await service.snapshotPendingCleanups(OWNER);
    expect(snapshot.records).toEqual(expect.arrayContaining([unsupported, malformed]));
    expect(await read(unsupported)).toEqual(unsupported);
    expect(await read(malformed)).toEqual(malformed);
  });

  it('does not retire or remove unsupported records and leaves their evidence unchanged', async () => {
    const unsupported = recordAt('user-a/project/task/unsupported-only.png', 'unsupported-only', 'archive');
    await seed(unsupported);
    const client = createClient();

    const result = await service.flushPendingCleanups(client.client, { ownerUserId: OWNER });

    expect(client.rpc).not.toHaveBeenCalled();
    expect(client.from).not.toHaveBeenCalled();
    expect(result).toMatchObject({ ok: false, deletedCount: 0, remainingCount: 1 });
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toContain('unsupported bucket');
    expect(await read(unsupported)).toEqual(unsupported);
    expect(await service.listPendingCleanups(OWNER)).toEqual([unsupported]);
  });

  it('ignores a flush bucket override and removes a legacy no-bucket record only from attachments', async () => {
    const path = 'user-a/project/task/legacy.png';
    await service.enqueuePaths([path], {
      ownerUserId: OWNER,
      operationId: 'legacy-operation',
    });
    const client = createClient();

    const result = await service.flushPendingCleanups(client.client, {
      ownerUserId: OWNER,
      bucketName: 'archive',
    });

    expect(client.rpc).toHaveBeenCalledOnce();
    expect(client.from).toHaveBeenCalledWith('attachments');
    expect(client.from).not.toHaveBeenCalledWith('archive');
    expect(client.removes.size).toBe(1);
    expect(client.removeFor('attachments')).toHaveBeenCalledWith([path]);
    expect(result).toMatchObject({ ok: true, deletedCount: 1, remainingCount: 0, errors: [] });
  });

  it('deletes only safe records in a mixed flush and reports the retained unsupported evidence', async () => {
    const safePath = 'user-a/project/task/safe-mixed.png';
    const unsupported = recordAt('user-a/project/task/unsupported-mixed.png', 'unsupported-mixed', 'archive');
    await service.enqueuePaths([safePath], {
      ownerUserId: OWNER,
      operationId: 'safe-mixed',
      bucketName: 'attachments',
    });
    await seed(unsupported);
    const client = createClient();

    const result = await service.flushPendingCleanups(client.client, { ownerUserId: OWNER });

    expect(client.rpc).toHaveBeenCalledOnce();
    expect(client.rpc).toHaveBeenCalledWith('retire_attachment_objects', {
      p_owner_id: OWNER,
      p_objects: [{ object_path: safePath, operation_id: 'safe-mixed' }],
      p_reason: 'local-cleanup-replay',
    });
    expect(client.from).toHaveBeenCalledWith('attachments');
    expect(client.removes.size).toBe(1);
    expect(client.removeFor('attachments')).toHaveBeenCalledWith([safePath]);
    expect(result).toMatchObject({ ok: false, deletedCount: 1, remainingCount: 1 });
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toContain('unsupported bucket');
    expect(await read(unsupported)).toEqual(unsupported);
    expect(await service.listPendingCleanups(OWNER)).toEqual([unsupported]);
  });

  it('accepts explicit attachments and legacy no-bucket records on the existing v2 key', async () => {
    const explicitPath = 'user-a/project/task/explicit.png';
    const legacyPath = 'user-a/project/task/legacy-baseline.png';
    const [explicit] = await service.enqueuePaths([explicitPath], {
      ownerUserId: OWNER,
      operationId: 'explicit-operation',
      bucketName: 'attachments',
    });
    const [legacy] = await service.enqueuePaths([legacyPath], {
      ownerUserId: OWNER,
      operationId: 'legacy-baseline-operation',
    });

    expect(explicit?.bucketName).toBe('attachments');
    expect(await get(storageKey(explicitPath, 'explicit-operation'), cleanupStore)).toEqual(explicit);
    expect(legacy).not.toHaveProperty('bucketName');
    expect(await get(storageKey(legacyPath, 'legacy-baseline-operation'), cleanupStore)).toEqual(legacy);

    const client = createClient();
    const result = await service.flushPendingCleanups(client.client, { ownerUserId: OWNER });

    expect(result).toMatchObject({ ok: true, deletedCount: 2, remainingCount: 0, errors: [] });
    expect(client.from).toHaveBeenCalledWith('attachments');
    expect(client.removeFor('attachments')).toHaveBeenCalledWith([explicitPath, legacyPath]);
  });
});
