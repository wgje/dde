import { describe, expect, it, vi } from 'vitest';
import { createStartupOfflineSnapshotProjectDataService } from '../app/core/services/sync/project-data-offline-snapshot.spec-harness';
import { readOfflineSnapshotFromIdb } from '../app/core/services/sync/project-data.service.spec-context';
import { createProject, createTask } from './task-trash.service.spec-helpers';

describe('real offline snapshot relation roundtrip', () => {
  it('retains every original relation byte across durable save, readback and startup load', async () => {
    const owner = crypto.randomUUID();
    const stamp = '2026-12-07T00:00:00.000Z';
    const parent = createTask({ deletedAt: stamp });
    const child = createTask({ parentId: parent.id });
    const connections = [
      { id: crypto.randomUUID(), source: parent.id, target: child.id, deletedAt: stamp,
        title: 'Original tombstone body', description: 'Retain replay evidence', updatedAt: stamp },
      { id: crypto.randomUUID(), source: parent.id, target: child.id, deletedAt: null,
        title: 'Independent legacy relation', updatedAt: stamp },
    ];
    const project = { ...createProject([parent, child]), id: crypto.randomUUID(), connections };
    const service = createStartupOfflineSnapshotProjectDataService({
      authService: { currentUserId: vi.fn(() => owner) },
    });
    await service.saveOfflineSnapshotAndWait([project], owner);
    const raw = await readOfflineSnapshotFromIdb(owner);
    expect(raw).not.toBeNull();
    const durable = JSON.parse(raw!);
    expect(durable.ownerUserId).toBe(owner);
    expect(durable.projects[0].connections).toEqual(connections);
    const startup = await service.loadStartupOfflineSnapshot();
    expect(startup.ownerUserId).toBe(owner);
    expect(startup.projects).toEqual([project]);
  });
});
