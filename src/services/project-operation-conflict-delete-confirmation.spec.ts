import { beforeEach, describe, expect, it } from 'vitest';
import { createProject, createProjectOperationServiceSpecContext } from './project-operation.test-harness';

describe('project conflict durable deletion confirmation', () => {
  let context: ReturnType<typeof createProjectOperationServiceSpecContext>;
  beforeEach(() => { context = createProjectOperationServiceSpecContext(); });

  it.each([false, true])('only clears active conflict after confirmed persistent deletion: %s', async deleted => {
    const { service, mockConflictStorage, mockProjectState, mockSyncCoordinator } = context;
    const projectId = 'project-delete-confirmation';
    const localProject = createProject({ id: projectId, name: 'Local', version: 4 });
    const remoteProject = createProject({ id: projectId, name: 'Remote', version: 3 });
    const resolvedProject = createProject({ id: projectId, name: 'Chosen local', version: 5 });
    const conflictedAt = '2026-12-02T00:00:00.000Z';
    const active = { projectId, local: localProject, remote: remoteProject, conflictedAt };
    mockProjectState.getProjectWithCurrentData.mockReturnValue(localProject);
    mockSyncCoordinator.conflictData.mockReturnValue(active);
    mockConflictStorage.getConflict.mockResolvedValue({
      projectId, ownerUserId: 'local-user', localProject, remoteProject,
      remoteSnapshotFresh: true, conflictedAt, localVersion: 4, remoteVersion: 3,
      reason: 'version_mismatch', acknowledged: false,
    });
    mockConflictStorage.deleteConflict.mockResolvedValue(deleted);
    mockSyncCoordinator.resolveConflict.mockResolvedValue({ ok: true, value: resolvedProject });

    await expect(service.resolveConflict(projectId, 'local')).resolves.toBe(deleted);
    expect(mockConflictStorage.deleteConflict).toHaveBeenCalled();
    expect(mockSyncCoordinator.clearActiveConflict).toHaveBeenCalledTimes(deleted ? 1 : 0);
  });
});
