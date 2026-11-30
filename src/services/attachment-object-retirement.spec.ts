import { describe, expect, it, vi } from 'vitest';
import { retireAttachmentObjectsBeforeDelete } from '../../supabase/functions/_shared/attachment-object-retirement';

const intent = { ownerUserId: 'owner', path: 'owner/project/task/file.txt', operationId: 'op-a' };
function receipt(objects: unknown = [{ path: intent.path, operationId: intent.operationId, status: 'retired' }]) {
  return { status: 'retired', ownerId: 'owner', objects };
}

describe('attachment retirement deletion gate', () => {
  it('requires a bound owner/path/operation receipt before permitting deletion', async () => {
    const rpc = vi.fn().mockResolvedValue({ data: receipt(), error: null });
    expect(await retireAttachmentObjectsBeforeDelete({ rpc }, [intent], 'test')).toEqual({ ok: true });
    expect(rpc).toHaveBeenCalledWith('retire_attachment_objects', {
      p_owner_id: intent.ownerUserId, p_objects: [{ object_path: intent.path, operation_id: intent.operationId }], p_reason: 'test',
    });
  });
  it.each([true, null, { status: 'referenced' }, { ...receipt(), ownerId: 'foreign' }, receipt([]), receipt([{ path: intent.path, operationId: 'other', status: 'retired' }])])(
    'refuses missing, rejected, or mismatched receipt %j', async data => {
      const rpc = vi.fn().mockResolvedValue({ data, error: null });
      expect((await retireAttachmentObjectsBeforeDelete({ rpc }, [intent], 'test')).ok).toBe(false);
    },
  );
  it('keeps unknown and unavailable RPC results out of Storage deletion', async () => {
    expect((await retireAttachmentObjectsBeforeDelete({}, [intent], 'test')).ok).toBe(false);
    expect((await retireAttachmentObjectsBeforeDelete({ rpc: vi.fn().mockRejectedValue(new Error('network')) }, [intent], 'test')).ok).toBe(false);
  });
  it('rejects an owner change after the retirement call', async () => {
    let current = true;
    const rpc = vi.fn(async () => { current = false; return { data: receipt(), error: null }; });
    expect((await retireAttachmentObjectsBeforeDelete({ rpc }, [intent], 'test', () => current)).ok).toBe(false);
  });
  it('retires a path once when multiple pending operations reference the same object', async () => {
    const newer = { ...intent, operationId: 'op-b' };
    const rpc = vi.fn().mockResolvedValue({ data: receipt(), error: null });
    expect(await retireAttachmentObjectsBeforeDelete({ rpc }, [intent, newer], 'test')).toEqual({ ok: true });
    expect(rpc).toHaveBeenCalledOnce();
    expect(rpc).toHaveBeenCalledWith('retire_attachment_objects', {
      p_owner_id: intent.ownerUserId,
      p_objects: [{ object_path: intent.path, operation_id: intent.operationId }],
      p_reason: 'test',
    });
  });
  it('accepts a durable already-retired proof with the persisted operation identity', async () => {
    const other = { ...intent, path: 'owner/project/task/other.txt', operationId: 'op-b' };
    const rpc = vi.fn().mockResolvedValue({ data: receipt([
      { path: intent.path, operationId: intent.operationId, status: 'retired' },
      { path: other.path, operationId: 'op-before', status: 'already-retired' },
    ]), error: null });
    expect(await retireAttachmentObjectsBeforeDelete({ rpc }, [intent, other], 'test')).toEqual({ ok: true });
  });
  it('rejects unsafe paths and foreign owners without calling the RPC', async () => {
    const rpc = vi.fn();
    for (const invalid of [{ ...intent, path: 'owner/../task/file.txt' }, { ...intent, ownerUserId: 'foreign' }]) {
      expect((await retireAttachmentObjectsBeforeDelete({ rpc }, [intent, invalid], 'test')).ok).toBe(false);
    }
    expect(rpc).not.toHaveBeenCalled();
  });
});
