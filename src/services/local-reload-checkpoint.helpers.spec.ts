import { describe, expect, it } from 'vitest';
import type { Project } from '../models';
import type { DeadLetterItem, QueuedAction } from './action-queue.types';
import type { RetryQueueItem } from '../app/core/services/sync/retry-queue.types';
import {
  actionFingerprints,
  canonicalDurableSnapshotProjects,
  canonicalProjects,
  cursorFingerprints,
  deadLetterFingerprints,
  durableSnapshotCursorFingerprints,
  isSameReloadWitness,
  retryFingerprints,
  validateReloadProjects,
  verifyReloadCheckpoint,
  type DurableReloadWitness,
  type ReloadCapturedWitness,
} from './local-reload-checkpoint.helpers';

const OWNER = 'owner-1';
const FENCE = '7:owner-1:';

function project(id: string, content = 'stable content'): Project {
  return {
    id,
    name: id,
    description: '',
    createdDate: '2026-12-07T00:00:00.000Z',
    updatedAt: '2026-12-07T00:00:00.000Z',
    version: 1,
    tasks: [{
      id: `${id}-task`,
      title: 'task',
      content,
      stage: 'todo',
      parentId: null,
      order: 0,
      rank: 0,
      x: 0,
      y: 0,
      createdAt: '2026-12-07T00:00:00.000Z',
      updatedAt: '2026-12-07T00:00:00.000Z',
    }],
    connections: [],
  } as unknown as Project;
}

function durableProject(id: string, content = 'stable content'): Project {
  const createdAt = '2026-12-07T00:00:00.000Z';
  return {
    id,
    name: id,
    description: '',
    createdDate: createdAt,
    updatedAt: createdAt,
    version: 1,
    tasks: [{
      id: `${id}-task`,
      title: 'task',
      content,
      displayId: '1',
      stage: 1,
      parentId: null,
      order: 0,
      rank: 0,
      status: 'active',
      x: 0,
      y: 0,
      createdDate: createdAt,
      updatedAt: createdAt,
    }],
    connections: [],
  } as Project;
}

function action(id: string, payload: unknown = { value: 1 }): QueuedAction {
  return {
    id,
    operationId: `op-${id}`,
    type: 'update',
    entityType: 'project',
    entityId: 'project-1',
    payload: payload as QueuedAction['payload'],
    timestamp: 1,
    retryCount: 0,
    syncState: 'pending_sync',
  };
}

function retryItem(id: string): RetryQueueItem {
  return {
    id,
    type: 'project',
    operation: 'upsert',
    data: { id: 'project-1' },
    projectId: 'project-1',
    retryCount: 0,
    createdAt: 1,
    sourceUserId: OWNER,
    operationId: `op-${id}`,
  } as unknown as RetryQueueItem;
}

function deadLetter(id: string): DeadLetterItem {
  return {
    action: action(id),
    failedAt: '2026-12-07T00:00:00.000Z',
    reason: 'business',
  };
}

function captured(overrides: Partial<ReloadCapturedWitness> = {}): ReloadCapturedWitness {
  return {
    ownerUserId: OWNER,
    ownerFence: FENCE,
    localChangeVersion: 4,
    inputEpoch: 0,
    projects: canonicalProjects([project('project-1')]),
    actionQueue: actionFingerprints([action('a1')]),
    retryQueue: retryFingerprints([retryItem('r1')]),
    deadLetters: deadLetterFingerprints([deadLetter('d1')]),
    cursors: cursorFingerprints({ 'project-1': { projectId: 'project-1', updatedAt: '2026-12-07T00:00:00.000Z', tasks: {}, connections: {} } as never }),
    ...overrides,
  };
}

function durable(overrides: Partial<DurableReloadWitness> = {}): DurableReloadWitness {
  const base = captured();
  return {
    projects: base.projects,
    actionQueue: base.actionQueue,
    retryQueue: base.retryQueue,
    deadLetters: base.deadLetters,
    cursors: base.cursors,
    metadata: true,
    ...overrides,
  };
}

describe('local reload checkpoint witness', () => {
  it('accepts only an exact snapshot/queue/cursor/metadata witness', () => {
    expect(verifyReloadCheckpoint(captured(), durable())).toMatchObject({ ok: true, projectCount: 1, actionQueueCount: 1 });
  });

  it('rejects the same project id when durable content is older', () => {
    const current = captured({ projects: canonicalProjects([project('project-1', 'new content')]) });
    const proof = verifyReloadCheckpoint(current, durable({ projects: canonicalProjects([project('project-1', 'old content')]) }));
    expect(proof.ok).toBe(false);
    expect(proof.reason).toBe('snapshot-mismatch');
  });

  it('rejects a metadata shell with only project ids', () => {
    const proof = verifyReloadCheckpoint(captured(), durable({ projects: JSON.stringify([{ id: 'project-1' }]) }));
    expect(proof.ok).toBe(false);
    expect(proof.reason).toBe('snapshot-mismatch');
  });

  it.each([
    ['duplicate project ids', [project('project-1'), project('project-1')]],
    ['null task content', [{ ...project('project-2'), tasks: [{ ...project('project-2').tasks[0], content: null }] } as unknown as Project]],
    ['invalid connection reference', [{ ...project('project-3'), connections: [{ id: 'c1', source: 'missing', target: 'project-3-task' }] } as unknown as Project]],
  ])('rejects %s as a whole batch', (_label, projects) => {
    expect(validateReloadProjects(projects as Project[]).ok).toBe(false);
  });

  it('rejects a queue that gained a pending action after capture', () => {
    const proof = verifyReloadCheckpoint(captured(), durable({ actionQueue: actionFingerprints([action('a1'), action('a2')]) }));
    expect(proof.ok).toBe(false);
    expect(proof.reason).toBe('action-queue-mismatch');
  });

  it('rejects a retry item or dead letter whose identity/payload changed', () => {
    expect(verifyReloadCheckpoint(captured(), durable({ retryQueue: [] })).reason).toBe('retry-queue-mismatch');
    expect(verifyReloadCheckpoint(captured(), durable({ deadLetters: [] })).reason).toBe('dead-letter-mismatch');
  });

  it('allows durable-only dead-letter evidence while requiring every captured dead letter', () => {
    const durableSuperset = deadLetterFingerprints([deadLetter('d1'), deadLetter('d2')]);
    expect(verifyReloadCheckpoint(captured(), durable({ deadLetters: durableSuperset })).ok).toBe(true);

    const durableMissingCaptured = deadLetterFingerprints([deadLetter('d2')]);
    expect(verifyReloadCheckpoint(captured(), durable({ deadLetters: durableMissingCaptured })).reason)
      .toBe('dead-letter-mismatch');
  });

  it('rejects a cursor whose durable value differs', () => {
    const proof = verifyReloadCheckpoint(captured(), durable({
      cursors: cursorFingerprints({ 'project-1': { projectId: 'project-1', updatedAt: '2026-12-08T00:00:00.000Z', tasks: {}, connections: {} } as never }),
    }));
    expect(proof.ok).toBe(false);
    expect(proof.reason).toBe('cursor-mismatch');
  });

  it('rejects missing recovery metadata', () => {
    expect(verifyReloadCheckpoint(captured(), durable({ metadata: false })).reason).toBe('metadata-missing');
  });

  it('validates the raw snapshot owner and projects before canonicalization', () => {
    const raw = JSON.stringify({ ownerUserId: OWNER, projects: [durableProject('project-1')] });
    expect(canonicalDurableSnapshotProjects(raw, OWNER)).toBe(canonicalProjects([durableProject('project-1')]));
    expect(canonicalDurableSnapshotProjects(raw, 'other-owner')).toBeNull();

    const malformedProject = durableProject('project-2');
    const malformed = JSON.stringify({
      ownerUserId: OWNER,
      projects: [{ ...malformedProject, tasks: [{ ...malformedProject.tasks[0], content: null }] }],
    });
    expect(canonicalDurableSnapshotProjects(malformed, OWNER)).toBeNull();
  });

  it('rejects duplicate durable cursor project ids instead of overwriting', () => {
    expect(durableSnapshotCursorFingerprints([
      { projectId: 'project-1', cursor: { id: 'a' } },
      { projectId: 'project-1', cursor: { id: 'b' } },
    ])).toBeNull();
  });

  it('keeps a retained connection loss visible during canonicalization', () => {
    const base = durableProject('project-1');
    const activeTask = base.tasks[0];
    const deletedTask = {
      ...activeTask,
      id: 'project-1-deleted-task',
      deletedAt: '2026-12-07T00:00:00.000Z',
    };
    const withRetainedConnection = {
      ...base,
      tasks: [activeTask, deletedTask],
      connections: [{
        id: 'retained-edge',
        source: activeTask.id,
        target: deletedTask.id,
      }],
    } as Project;
    const withoutRetainedConnection = {
      ...withRetainedConnection,
      connections: [],
    } as Project;

    expect(canonicalProjects([withRetainedConnection]))
      .not.toBe(canonicalProjects([withoutRetainedConnection]));

    const raw = JSON.stringify({ ownerUserId: OWNER, projects: [withRetainedConnection] });
    expect(canonicalDurableSnapshotProjects(raw, OWNER))
      .toBe(canonicalProjects([withRetainedConnection]));

    const proof = verifyReloadCheckpoint(
      captured({ projects: canonicalProjects([withRetainedConnection]) }),
      durable({ projects: canonicalProjects([withoutRetainedConnection]) }),
    );
    expect(proof.reason).toBe('snapshot-mismatch');
  });
  it('detects an editor input attempt even when no project mutation was published', () => {
    const base = captured();
    expect(isSameReloadWitness(base, { ...base, inputEpoch: base.inputEpoch + 1 })).toBe(false);
    expect(verifyReloadCheckpoint({ ...base, inputEpoch: base.inputEpoch + 1 }, durable()).ok).toBe(true);
  });
  it('detects A-B-A owner incarnation and edits made during the await gap', () => {
    const base = captured();
    expect(isSameReloadWitness(base, { ...base, ownerFence: '8:owner-1:' })).toBe(false);
    expect(isSameReloadWitness(base, { ...base, localChangeVersion: base.localChangeVersion + 1 })).toBe(false);
    expect(isSameReloadWitness(base, { ...base, projects: canonicalProjects([project('project-1', 'typed during update')]) })).toBe(false);
    expect(isSameReloadWitness(base, { ...base, actionQueue: [...base.actionQueue, 'new-action'] })).toBe(false);
    expect(isSameReloadWitness(base, { ...base })).toBe(true);
  });
});
