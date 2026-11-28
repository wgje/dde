import { describe, expect, it, vi } from 'vitest';

import {
  claimTaskAttachmentCleanup,
  drainAttachmentCleanupOutbox,
  type AttachmentCleanupOutboxClient,
} from '../../../supabase/functions/cleanup-attachments/cleanup-outbox';

import type { Attachment } from '../../models';
import { buildAttachmentStoragePath } from '../../services/attachment-storage-path.helpers';
import { restoreDeletedAttachment } from '../../services/attachment-soft-delete.helpers';

const oldGeneration = '11111111-1111-4111-8111-111111111111';
const newGeneration = '22222222-2222-4222-8222-222222222222';

function objectPath(attachment: Attachment): string {
  return buildAttachmentStoragePath({ userId: 'owner', projectId: 'project', taskId: 'task',
    attachmentId: attachment.id, fileName: attachment.name, storageGeneration: attachment.storageGeneration });
}
function deletedAttachment(): Attachment {
  return { id: 'same-attachment', name: 'file.txt', type: 'file', url: 'signed-old',
    createdAt: '2026-01-01T00:00:00.000Z', deletedAt: '2026-01-02T00:00:00.000Z', storageGeneration: oldGeneration };
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

type AttachmentCleanupRpc = AttachmentCleanupOutboxClient['rpc'];
type AttachmentCleanupRemove = ReturnType<AttachmentCleanupOutboxClient['storage']['from']>['remove'];

describe('cleanup attachment cloud outbox', () => {
  it('a cleanup request already sent cannot delete a restored incarnation', async () => {
    const original = deletedAttachment();
    const objects = new Set([objectPath(original)]);
    const entered = deferred();
    const release = deferred();
    const rpc = vi.fn<AttachmentCleanupRpc>(async name => name === 'claim_attachment_cleanup_jobs'
      ? { data: [{ bucket: 'attachments', object_path: objectPath(original), claim_token: 'claim-a', attempt_count: 0 }], error: null }
      : { data: true, error: null });
    const remove = vi.fn<AttachmentCleanupRemove>(async paths => {
      entered.resolve();
      await release.promise;
      paths.forEach(path => objects.delete(path));
      return { data: null, error: null };
    });
    const drain = drainAttachmentCleanupOutbox(createClient(rpc, remove), 1);
    await entered.promise;
    const { deletedAt: _deletedAt, ...replacement } = original;
    const restored = restoreDeletedAttachment(original, { ...replacement, storageGeneration: newGeneration, url: 'signed-new' });
    objects.add(objectPath(restored));
    release.resolve();
    expect((await drain).deletedCount).toBe(1);
    expect(restored.deletedAt).toBeUndefined();
    expect(restored.id).toBe(original.id);
    expect(objects.has(objectPath(restored))).toBe(true);
    expect(objects.has(objectPath(original))).toBe(false);
  });

  it('an expired worker cannot delete a later reupload after another worker completed', async () => {
    const original = deletedAttachment();
    const retiredPath = objectPath(original);
    const objects = new Set([retiredPath]);
    const entered = deferred();
    const release = deferred();
    const worker = (token: string, delayed: boolean) => {
      const rpc = vi.fn<AttachmentCleanupRpc>(async name => {
        if (name === 'claim_attachment_cleanup_jobs') return {
          data: [{ bucket: 'attachments', object_path: retiredPath, claim_token: token, attempt_count: 1 }], error: null };
        return { data: token === 'claim-b', error: null };
      });
      const remove = vi.fn<AttachmentCleanupRemove>(async paths => {
        if (delayed) { entered.resolve(); await release.promise; }
        paths.forEach(path => objects.delete(path));
        return { data: null, error: null };
      });
      return createClient(rpc, remove);
    };
    const workerA = drainAttachmentCleanupOutbox(worker('claim-a', true), 1);
    await entered.promise;
    expect((await drainAttachmentCleanupOutbox(worker('claim-b', false), 1)).deletedCount).toBe(1);
    const { deletedAt: _deletedAt, ...replacement } = original;
    const restored = restoreDeletedAttachment(original, { ...replacement, storageGeneration: newGeneration, url: 'signed-new' });
    objects.add(objectPath(restored));
    release.resolve();
    const staleResult = await workerA;
    expect(staleResult.deletedCount).toBe(0);
    expect(staleResult.errors).toContain(`${retiredPath}: cleanup completion claim was lost`);
    expect(objects.has(objectPath(restored))).toBe(true);
  });

  it('atomically claims task metadata and maps cleanup jobs to RPC payloads', async () => {
    const rpc = vi.fn<AttachmentCleanupRpc>().mockResolvedValue({ data: true, error: null });
    const client = createClient(rpc);

    const result = await claimTaskAttachmentCleanup(client, {
      taskId: 'task-1',
      projectId: 'project-1',
      expectedUpdatedAt: '2026-07-15T00:00:00.000Z',
      remainingAttachments: [],
      jobs: [{
        bucket: 'attachments',
        objectPath: 'owner-1/project-1/task-1/attachment-1.bin',
        ownerId: 'owner-1',
        projectId: 'project-1',
        taskId: 'task-1',
      }],
    });

    expect(result).toEqual({ claimed: true });
    expect(rpc).toHaveBeenCalledWith('claim_task_attachment_cleanup', {
      p_task_id: 'task-1',
      p_project_id: 'project-1',
      p_expected_updated_at: '2026-07-15T00:00:00.000Z',
      p_remaining_attachments: [],
      p_jobs: [{
        bucket: 'attachments',
        object_path: 'owner-1/project-1/task-1/attachment-1.bin',
        owner_id: 'owner-1',
        project_id: 'project-1',
        task_id: 'task-1',
      }],
    });
  });

  it('completes successful deletes and persists failed jobs for retry', async () => {
    const rpc = vi.fn<AttachmentCleanupRpc>(async (name) => {
      if (name === 'claim_attachment_cleanup_jobs') {
        return {
          data: [
            { bucket: 'attachments', object_path: 'owner/a', claim_token: 'token-a', attempt_count: 0 },
            { bucket: 'attachments', object_path: 'owner/b', claim_token: 'token-b', attempt_count: 2 },
          ],
          error: null,
        };
      }
      return { data: true, error: null };
    });
    const remove = vi.fn<AttachmentCleanupRemove>(async (paths) => ({
      data: null,
      error: paths[0] === 'owner/b' ? { message: 'storage unavailable' } : null,
    }));
    const client = createClient(rpc, remove);

    const result = await drainAttachmentCleanupOutbox(client, 50);

    expect(result).toEqual({
      claimedCount: 2,
      deletedCount: 1,
      errors: ['owner/b: storage unavailable'],
    });
    expect(rpc).toHaveBeenCalledWith('complete_attachment_cleanup_job', {
      p_bucket: 'attachments',
      p_object_path: 'owner/a',
      p_claim_token: 'token-a',
    });
    expect(rpc).toHaveBeenCalledWith('fail_attachment_cleanup_job', {
      p_bucket: 'attachments',
      p_object_path: 'owner/b',
      p_claim_token: 'token-b',
      p_error: 'owner/b: storage unavailable',
    });
  });

  it('keeps a successfully deleted job leased when completion acknowledgement fails', async () => {
    const rpc = vi.fn<AttachmentCleanupRpc>(async (name) => {
      if (name === 'claim_attachment_cleanup_jobs') {
        return {
          data: [{
            bucket: 'attachments',
            object_path: 'owner/a',
            claim_token: 'token-a',
            attempt_count: 0,
          }],
          error: null,
        };
      }
      if (name === 'complete_attachment_cleanup_job') {
        return { data: false, error: null };
      }
      return { data: true, error: null };
    });
    const client = createClient(rpc);

    const result = await drainAttachmentCleanupOutbox(client, 10);

    expect(result.deletedCount).toBe(0);
    expect(result.errors).toEqual([
      'owner/a: cleanup completion claim was lost',
    ]);
    expect(rpc).not.toHaveBeenCalledWith(
      'fail_attachment_cleanup_job',
      expect.anything(),
    );
  });
});

function createClient(
  rpc: AttachmentCleanupRpc,
  remove: AttachmentCleanupRemove = vi.fn<AttachmentCleanupRemove>()
    .mockResolvedValue({ data: null, error: null }),
): AttachmentCleanupOutboxClient {
  return {
    rpc,
    storage: {
      from: () => ({ remove }),
    },
  };
}
