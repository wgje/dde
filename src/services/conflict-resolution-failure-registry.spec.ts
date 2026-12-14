import { beforeEach, describe, expect, it } from 'vitest';
import { ConflictResolutionFailureRegistry } from './conflict-resolution-failure-registry';
import type { ConflictRecord } from './conflict-storage.helpers';
import type { Project } from '../models';

function project(id: string): Project {
  return {
    id, name: `项目 ${id}`, description: '', tasks: [], connections: [],
    createdDate: '2026-01-01T00:00:00.000Z',
    createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-02T00:00:00.000Z', version: 1,
  } as Project;
}

function record(ownerUserId: string): ConflictRecord {
  return {
    projectId: 'proj-1',
    ownerUserId,
    localProject: project('proj-1'),
    remoteProject: project('proj-1'),
    remoteSnapshotFresh: true,
    conflictedAt: '2026-01-03T00:00:00.000Z',
    localVersion: 1, remoteVersion: 2, reason: 'version_mismatch',
    operationConflicts: [{
      entityType: 'connection', entityId: 'conn-1', operationId: 'op-1',
      localEntity: { id: 'conn-1', source: 'task-1', target: 'task-2' },
      message: '身份冲突', conflictedAt: '2026-01-03T00:00:00.000Z', reason: 'identity-conflict',
    }],
  } as ConflictRecord;
}

describe('ConflictResolutionFailureRegistry', () => {
  let owner = 'user-a';
  let generation = 3;
  let fence = 'fence-a';
  let registry: ConflictResolutionFailureRegistry;

  beforeEach(() => {
    owner = 'user-a'; generation = 3; fence = 'fence-a';
    registry = new ConflictResolutionFailureRegistry({
      currentOwnerUserId: () => owner,
      sessionGeneration: () => generation,
      authFence: () => fence,
    });
  });

  function capture(target: ConflictRecord, action: 'merge' | 'plan' = 'merge'): void {
    registry.record({
      projectId: 'proj-1', action, ownerUserId: owner, sessionGeneration: generation,
      authFence: fence, conflictRecord: target, message: '连接身份无法安全自动合并',
      issues: [{ code: 'connection-endpoint-identity-conflict', source: 'task-1', target: 'task-2', candidateIds: ['conn-1', 'conn-2'] }],
      createdAt: '2026-01-04T00:00:00.000Z',
    });
  }

  it('stores a structured failure bound to owner/fence/session and the full fingerprint', () => {
    capture(record(owner));
    const failure = registry.read('proj-1');
    expect(failure?.code).toBe('CONNECTION_MERGE_BLOCKED');
    expect(failure?.action).toBe('merge');
    expect(failure?.ownerUserId).toBe('user-a');
    expect(failure?.originalEvidenceRetained).toBe(true);
    expect(failure?.actions).toEqual(['retry-remote', 'use-local', 'use-remote', 'export-conflict-evidence']);
    expect(failure?.conflictFullFingerprint.length).toBeGreaterThan(0);
  });

  it('never shows a prior owner failure under the same projectId', () => {
    capture(record(owner));
    expect(registry.read('proj-1')).not.toBeNull();

    owner = 'user-b';
    fence = 'fence-b';
    generation = 4;

    expect(registry.read('proj-1')).toBeNull();
  });

  it('invalidates on fence or session generation change', () => {
    capture(record(owner));
    fence = 'rotated';
    expect(registry.read('proj-1')).toBeNull();

    capture(record(owner));
    generation = 99;
    expect(registry.read('proj-1')).toBeNull();
  });

  it('invalidates when the stored conflict fingerprint advances', () => {
    const original = record(owner);
    capture(original);
    const failure = registry.read('proj-1');
    if (!failure) throw new Error('expected failure');
    expect(registry.matchesStoredConflict(failure, original)).toBe(true);

    const advanced = { ...original, localVersion: 5 };
    expect(registry.matchesStoredConflict(failure, advanced)).toBe(false);

    const advancedEvidence = { ...original, acknowledged: true };
    expect(registry.matchesStoredConflict(failure, advancedEvidence)).toBe(false);

    expect(registry.matchesStoredConflict(failure, null)).toBe(false);
    expect(registry.matchesStoredConflict(failure, record('user-b'))).toBe(false);
  });

  it('clears on a new resolution attempt and after a successful finalize', () => {
    capture(record(owner));
    registry.clear('proj-1');
    expect(registry.read('proj-1')).toBeNull();

    capture(record(owner));
    registry.clear('proj-1', owner);
    expect(registry.read('proj-1')).toBeNull();

    capture(record(owner));
    expect(registry.read('proj-1')).not.toBeNull();
    owner = 'user-b'; fence = 'fence-b'; generation = 4;
    // Another owner clearing must not resurrect or leak the prior entry.
    expect(registry.read('proj-1')).toBeNull();
  });
});
