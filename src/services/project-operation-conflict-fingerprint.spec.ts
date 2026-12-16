import { describe, expect, it } from 'vitest';
import type { Project } from '../models';
import {
  captureConflictResolutionFingerprint,
  captureConflictFingerprint,
  doesActiveConflictMatchSnapshot,
  doesStoredConflictMatchFingerprint,
  doesStoredConflictMatchResolutionFingerprint,
} from './project-operation-conflict-fingerprint';

function project(id: string, version: number): Project {
  return {
    id,
    version,
    name: id,
    description: '',
    createdDate: '2026-01-01T00:00:00.000Z',
    tasks: [],
    connections: [],
  };
}

describe('project-operation-conflict-fingerprint', () => {
  it('prefers the newer stored conflict fingerprint over the active conflict', () => {
    const fingerprint = captureConflictFingerprint(
      {
        projectId: 'project-1',
        ownerUserId: 'stored-owner',
        conflictedAt: '2026-01-02T00:00:00.000Z',
        localVersion: 4,
        remoteVersion: 5,
        pendingTaskDeleteIds: ['b', 'a'],
      },
      {
        projectId: 'project-1',
        conflictedAt: '2026-01-01T00:00:00.000Z',
        local: project('project-1', 2),
        remote: project('project-1', 3),
        pendingTaskDeleteIds: ['c'],
      },
      'active-owner',
    );

    expect(fingerprint).toEqual({
      projectId: 'project-1',
      ownerUserId: 'stored-owner',
      conflictedAt: '2026-01-02T00:00:00.000Z',
      localVersion: 4,
      remoteVersion: 5,
      pendingTaskDeleteIds: ['b', 'a'],
      pendingTaskDeleteBaseUpdatedAtMap: {},
      operationConflictFingerprints: [],
    });
  });

  it('falls back to owner context when stored conflict has no owner', () => {
    const fingerprint = captureConflictFingerprint(
      {
        projectId: 'project-1',
        conflictedAt: '2026-01-02T00:00:00.000Z',
        localVersion: 4,
        pendingTaskDeleteIds: [],
      },
      null,
      'owner-1',
    );

    expect(fingerprint.ownerUserId).toBe('owner-1');
    expect(fingerprint.remoteVersion).toBeUndefined();
  });

  it('matches stored conflict fingerprints with order-insensitive pending deletes', () => {
    expect(doesStoredConflictMatchFingerprint(
      {
        projectId: 'project-1',
        ownerUserId: 'owner-1',
        conflictedAt: '2026-01-02T00:00:00.000Z',
        localVersion: 4,
        remoteVersion: 0,
        pendingTaskDeleteIds: ['b', 'a'],
        pendingTaskDeleteBaseUpdatedAtMap: {
          a: null,
          b: '2026-01-02T00:00:00.000Z',
        },
      },
      {
        projectId: 'project-1',
        ownerUserId: 'owner-1',
        conflictedAt: '2026-01-02T00:00:00.000Z',
        localVersion: 4,
        pendingTaskDeleteIds: ['a', 'b'],
        pendingTaskDeleteBaseUpdatedAtMap: {
          b: '2026-01-02T00:00:00.000Z',
          a: null,
        },
      },
    )).toBe(true);
  });

  it('does not match stored conflict fingerprints when delete CAS baselines differ', () => {
    expect(doesStoredConflictMatchFingerprint(
      {
        projectId: 'project-1',
        ownerUserId: 'owner-1',
        conflictedAt: '2026-01-02T00:00:00.000Z',
        localVersion: 4,
        remoteVersion: 0,
        pendingTaskDeleteIds: ['a'],
        pendingTaskDeleteBaseUpdatedAtMap: {
          a: '2026-01-02T00:00:00.000Z',
        },
      },
      {
        projectId: 'project-1',
        ownerUserId: 'owner-1',
        conflictedAt: '2026-01-02T00:00:00.000Z',
        localVersion: 4,
        pendingTaskDeleteIds: ['a'],
        pendingTaskDeleteBaseUpdatedAtMap: {
          a: '2026-01-03T00:00:00.000Z',
        },
      },
    )).toBe(false);
  });

  it('matches active conflict snapshots by versions, timestamp, and pending deletes', () => {
    expect(doesActiveConflictMatchSnapshot(
      {
        projectId: 'project-1',
        conflictedAt: '2026-01-02T00:00:00.000Z',
        localProject: project('project-1', 4),
        remoteProject: project('project-1', 5),
        pendingTaskDeleteIds: ['b', 'a'],
        pendingTaskDeleteBaseUpdatedAtMap: {
          a: null,
          b: '2026-01-02T00:00:00.000Z',
        },
      },
      {
        projectId: 'project-1',
        conflictedAt: '2026-01-02T00:00:00.000Z',
        local: project('project-1', 4),
        remote: project('project-1', 5),
        pendingTaskDeleteIds: ['a', 'b'],
        pendingTaskDeleteBaseUpdatedAtMap: {
          b: '2026-01-02T00:00:00.000Z',
          a: null,
        },
      },
    )).toBe(true);
  });

  it('does not match active conflict snapshots when delete CAS baselines differ', () => {
    expect(doesActiveConflictMatchSnapshot(
      {
        projectId: 'project-1',
        conflictedAt: '2026-01-02T00:00:00.000Z',
        localProject: project('project-1', 4),
        remoteProject: project('project-1', 5),
        pendingTaskDeleteIds: ['a'],
        pendingTaskDeleteBaseUpdatedAtMap: {
          a: '2026-01-02T00:00:00.000Z',
        },
      },
      {
        projectId: 'project-1',
        conflictedAt: '2026-01-02T00:00:00.000Z',
        local: project('project-1', 4),
        remote: project('project-1', 5),
        pendingTaskDeleteIds: ['a'],
        pendingTaskDeleteBaseUpdatedAtMap: {
          a: '2026-01-03T00:00:00.000Z',
        },
      },
    )).toBe(false);
  });
  it('matches the decision basis across recapture timestamps while keeping the durable fingerprint strict', () => {
    const local = project('project-1', 4);
    const remote = project('project-1', 5);
    const localTask = { id: 'task-1', title: 'Local' } as Project['tasks'][number];
    const localTaskTwo = { id: 'task-2', title: 'Local two' } as Project['tasks'][number];
    const remoteTask = { id: 'task-1', title: 'Remote' } as Project['tasks'][number];
    local.tasks = [localTask, localTaskTwo];
    remote.tasks = [remoteTask];
    const operationConflict = {
      actionId: 'action-1', actionType: 'task:update' as const, entityType: 'task' as const,
      entityId: 'task-1', projectId: 'project-1', operationId: 'attempt-1',
      localEntity: localTask, remoteEntity: remoteTask, code: 'TASK_REMOTE_NEWER',
      message: 'Remote task is newer', conflictedAt: '2026-01-02T00:00:00.000Z',
      reason: 'remote-newer' as const,
    };
    const original = {
      projectId: 'project-1', ownerUserId: 'owner-1', localProject: local, remoteProject: remote,
      remoteSnapshotFresh: true, conflictedAt: '2026-01-02T00:00:00.000Z',
      localVersion: 4, remoteVersion: 5, reason: 'version_mismatch' as const,
      pendingTaskDeleteIds: ['task-delete-1'], operationConflicts: [operationConflict],
    };
    const recaptured = {
      ...original,
      localProject: { ...local, tasks: [localTaskTwo, localTask] },
      conflictedAt: '2026-01-02T00:00:08.000Z',
      operationConflicts: [{
        ...operationConflict,
        actionId: 'action-1-retry',
        operationId: 'attempt-2',
        conflictedAt: '2026-01-02T00:00:08.000Z',
      }],
    };

    const resolutionFingerprint = captureConflictResolutionFingerprint(original, 'owner-1');
    const durableFingerprint = captureConflictFingerprint(original, null, 'owner-1');

    expect(captureConflictResolutionFingerprint(recaptured, 'owner-1')).toEqual(resolutionFingerprint);
    expect(doesStoredConflictMatchResolutionFingerprint(recaptured, resolutionFingerprint)).toBe(true);
    expect(doesStoredConflictMatchFingerprint(recaptured, durableFingerprint)).toBe(false);
  });

  it('invalidates the decision basis when remote content, freshness, or pending deletes change', () => {
    const local = project('project-1', 4);
    const remote = project('project-1', 5);
    const original = {
      projectId: 'project-1', ownerUserId: 'owner-1', localProject: local, remoteProject: remote,
      remoteSnapshotFresh: true, conflictedAt: '2026-01-02T00:00:00.000Z',
      localVersion: 4, remoteVersion: 5, reason: 'version_mismatch' as const,
      pendingTaskDeleteIds: ['task-delete-1'],
    };
    const fingerprint = captureConflictResolutionFingerprint(original, 'owner-1');

    expect(doesStoredConflictMatchResolutionFingerprint({
      ...original,
      remoteProject: project('project-1', 6),
    }, fingerprint)).toBe(false);
    expect(doesStoredConflictMatchResolutionFingerprint({
      ...original,
      remoteSnapshotFresh: false,
    }, fingerprint)).toBe(false);
    expect(doesStoredConflictMatchResolutionFingerprint({
      ...original,
      pendingTaskDeleteIds: ['task-delete-2'],
    }, fingerprint)).toBe(false);
  });
});
