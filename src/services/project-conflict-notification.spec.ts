import { describe, expect, it, vi } from 'vitest';
import { captureActionQueueConflict } from './project-conflict-capture.service';
import type { ConflictRecord } from './conflict-storage.helpers';
import { createProject } from './project-operation.test-harness';

function createCaptureHarness() {
  let owner = 'owner-a';
  const records = new Map<string, ConflictRecord>();
  const storage = {
    getConflict: vi.fn(async (projectId: string) => records.get(`${owner}:${projectId}`) ?? null),
    saveConflict: vi.fn(async (record: ConflictRecord) => {
      records.set(`${record.ownerUserId}:${record.projectId}`, record);
      return true;
    }),
  };
  const warn = vi.fn();
  const project = createProject({ id: 'notification-project', name: 'My local draft' });
  const deps = { storage, saveConflict: storage.saveConflict, warn };
  const capture = (projectId = project.id) => captureActionQueueConflict({
    localProject: { ...project, id: projectId }, ownerUserId: owner,
    isCurrent: () => true, loadRemoteProject: async () => null, remoteHandler: null,
  }, deps);
  return { records, storage, warn, capture, project, setOwner: (value: string) => { owner = value; } };
}

describe('durable conflict notification lifecycle', () => {
  it('announces one unresolved owner/project conflict across repeated batches beyond the toast time window', async () => {
    const h = createCaptureHarness();
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2026-12-01T10:00:00.000Z'));
      expect(await h.capture()).toBe(true);
      vi.setSystemTime(new Date('2026-12-01T10:01:00.000Z'));
      expect(await h.capture()).toBe(true);
      expect(h.storage.saveConflict).toHaveBeenCalledTimes(2);
      expect(h.warn).toHaveBeenCalledOnce();
      expect(h.warn.mock.calls[0]?.[1]).toContain(h.project.name);
    } finally { vi.useRealTimers(); }
  });

  it('keeps a durable unresolved conflict visible across service instances without announcing it again', async () => {
    const h = createCaptureHarness();
    expect(await h.capture()).toBe(true);

    const nextWarning = vi.fn();
    const reopenedStorage = { ...h.storage };
    expect(await captureActionQueueConflict({
      localProject: h.project, ownerUserId: 'owner-a', isCurrent: () => true,
      loadRemoteProject: async () => null, remoteHandler: null,
    }, { saveConflict: reopenedStorage.saveConflict, storage: reopenedStorage, warn: nextWarning })).toBe(true);

    expect(h.records.get('owner-a:notification-project')).toEqual(expect.objectContaining({ acknowledged: false }));
    expect(h.storage.saveConflict).toHaveBeenCalledTimes(2);
    expect(nextWarning).not.toHaveBeenCalled();
  });

  it('announces a new conflict after the prior durable conflict was resolved', async () => {
    const h = createCaptureHarness();
    await h.capture();
    await h.capture();
    h.records.clear();
    await h.capture();
    expect(h.warn).toHaveBeenCalledTimes(2);
  });

  it('keeps owner and project notification lifecycles separate', async () => {
    const h = createCaptureHarness();
    await h.capture();
    await h.capture('another-project');
    h.setOwner('owner-b');
    await h.capture();
    await h.capture();
    expect(h.warn).toHaveBeenCalledTimes(3);
  });

  it('never announces conflict-center capture when durable storage rejects it', async () => {
    const h = createCaptureHarness();
    h.storage.saveConflict.mockResolvedValueOnce(false);
    expect(await h.capture()).toBe(false);
    expect(h.warn).not.toHaveBeenCalled();
    expect(await h.capture()).toBe(true);
    expect(h.warn).toHaveBeenCalledOnce();
  });
});
