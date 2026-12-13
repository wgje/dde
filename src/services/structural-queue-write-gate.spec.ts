import { describe, expect, it } from 'vitest';

import type { QueuedAction } from './action-queue.types';
import {
  isQueuedEntityWriteFenced,
  isStructuralSettlementPayload,
  isWholeProjectWriteFenced,
  resolveStructuralQueueWriteGate,
} from './structural-queue-write-gate';

const PROJECT_ID = 'project-a';
const OWNER = 'owner-a';
const MEMBER_TASK = 'task-member';
const OTHER_TASK = 'task-other';
const MANIFEST_CONNECTION = 'connection-member';
const OTHER_CONNECTION = 'connection-other';
const planValues = {
  parentId: null,
  stage: 1,
  order: 0,
  rank: 500,
  x: 0,
  y: 0,
  shortId: null,
  deletedAt: null,
  parkingMeta: null,
};

function keepChildrenAction(overrides: {
  owner?: string | null;
  projectId?: string;
  taskId?: string;
  connectionId?: string;
  keepChildren?: unknown;
} = {}): QueuedAction {
  const taskId = overrides.taskId ?? MEMBER_TASK;
  return {
    id: 'structural-action',
    operationId: 'structural-operation',
    type: 'delete',
    entityType: 'task',
    entityId: taskId,
    payload: {
      taskId,
      projectId: overrides.projectId ?? PROJECT_ID,
      sourceUserId: overrides.owner === undefined ? OWNER : overrides.owner ?? undefined,
      structureKeepChildren: overrides.keepChildren ?? {
        version: 1,
        kind: 'keep-children',
        projectId: overrides.projectId ?? PROJECT_ID,
        deletedTaskId: taskId,
        members: [{
          taskId,
          pre: planValues,
          post: planValues,
        }],
        connectionIds: [overrides.connectionId ?? MANIFEST_CONNECTION],
      },
    },
  } as unknown as QueuedAction;
}

function plainTaskUpdate(taskId: string): QueuedAction {
  return {
    id: 'plain-action', operationId: 'plain-operation', type: 'update',
    entityType: 'task', entityId: taskId,
    payload: { task: { id: taskId }, projectId: PROJECT_ID, sourceUserId: OWNER },
  } as unknown as QueuedAction;
}

describe('structural queue write gate', () => {
  it('is clear when no structural plan exists for the owner/project', () => {
    const gate = resolveStructuralQueueWriteGate({
      getProjectPendingWriteState: () => 'pending',
      getPendingActionsForProject: () => [plainTaskUpdate(OTHER_TASK)],
    }, PROJECT_ID, OWNER);

    expect(gate.state).toBe('clear');
    expect(isQueuedEntityWriteFenced(gate, { taskId: MEMBER_TASK })).toBe(false);
    expect(isWholeProjectWriteFenced(gate)).toBe(false);
  });

  it('collects exact member tasks and manifest connections for the same owner/project', () => {
    const gate = resolveStructuralQueueWriteGate({
      getProjectPendingWriteState: () => 'pending',
      getPendingActionsForProject: () => [keepChildrenAction()],
    }, PROJECT_ID, OWNER);

    expect(gate.state).toBe('fenced');
    expect(isQueuedEntityWriteFenced(gate, { taskId: MEMBER_TASK })).toBe(true);
    expect(isQueuedEntityWriteFenced(gate, { connectionId: MANIFEST_CONNECTION })).toBe(true);
    expect(isQueuedEntityWriteFenced(gate, { taskId: OTHER_TASK })).toBe(false);
    expect(isQueuedEntityWriteFenced(gate, { connectionId: OTHER_CONNECTION })).toBe(false);
    expect(isWholeProjectWriteFenced(gate)).toBe(true);
  });

  it('ignores foreign owners, other projects and non-structural task actions', () => {
    const gate = resolveStructuralQueueWriteGate({
      getProjectPendingWriteState: () => 'pending',
      getPendingActionsForProject: () => [
        keepChildrenAction({ owner: 'owner-b' }),
        keepChildrenAction({ projectId: 'project-b' }),
        plainTaskUpdate(MEMBER_TASK),
      ],
    }, PROJECT_ID, OWNER);

    expect(gate.state).toBe('clear');
  });

  it('fails closed when owner/project evidence is missing', () => {
    const queue = {
      getProjectPendingWriteState: () => 'clear' as const,
      getPendingActionsForProject: () => [],
    };

    expect(resolveStructuralQueueWriteGate(queue, '', OWNER).state).toBe('unknown');
    expect(resolveStructuralQueueWriteGate(queue, PROJECT_ID, '').state).toBe('unknown');
    expect(isQueuedEntityWriteFenced({ state: 'unknown' }, { taskId: MEMBER_TASK })).toBe(true);
    expect(isWholeProjectWriteFenced({ state: 'unknown' })).toBe(true);
  });

  it('fails closed when the queue reports unknown owner state', () => {
    const gate = resolveStructuralQueueWriteGate({
      getProjectPendingWriteState: () => 'unknown',
      getPendingActionsForProject: () => [],
    }, PROJECT_ID, OWNER);

    expect(gate.state).toBe('unknown');
  });

  it('fences evidenced ids for an owner-less legacy plan', () => {
    const gate = resolveStructuralQueueWriteGate({
      getProjectPendingWriteState: () => 'pending',
      getPendingActionsForProject: () => [keepChildrenAction({ owner: null })],
    }, PROJECT_ID, OWNER);

    expect(gate.state).toBe('fenced');
    expect(isQueuedEntityWriteFenced(gate, { taskId: MEMBER_TASK })).toBe(true);
    expect(isQueuedEntityWriteFenced(gate, { connectionId: MANIFEST_CONNECTION })).toBe(true);
    expect(isQueuedEntityWriteFenced(gate, { taskId: OTHER_TASK })).toBe(false);
    expect(isWholeProjectWriteFenced(gate)).toBe(true);
  });

  it('fails closed when an owner-less structural row cannot be enumerated', () => {
    const gate = resolveStructuralQueueWriteGate({
      getProjectPendingWriteState: () => 'pending',
      getPendingActionsForProject: () => [keepChildrenAction({ owner: null, keepChildren: 'corrupt' })],
    }, PROJECT_ID, OWNER);

    expect(gate.state).toBe('unknown');
    expect(isQueuedEntityWriteFenced(gate, { taskId: OTHER_TASK })).toBe(true);
  });

  it('does not swallow a malformed structural row mixed with a valid plan', () => {
    const gate = resolveStructuralQueueWriteGate({
      getProjectPendingWriteState: () => 'pending',
      getPendingActionsForProject: () => [
        keepChildrenAction(),
        keepChildrenAction({ taskId: OTHER_TASK, keepChildren: 'corrupt' }),
      ],
    }, PROJECT_ID, OWNER);

    expect(gate.state).toBe('unknown');
  });

  it('treats missing, blank or non-string project evidence as unknown', () => {
    for (const projectId of [undefined, null, '', '   ', 42, {}]) {
      const action = keepChildrenAction();
      const payload = {
        ...(action.payload as unknown as Record<string, unknown>),
        projectId,
      } as Record<string, unknown>;
      (payload.structureKeepChildren as Record<string, unknown>).projectId = projectId;
      const gate = resolveStructuralQueueWriteGate({
        getProjectPendingWriteState: () => 'pending',
        getPendingActionsForProject: () => [{ ...action, payload } as unknown as QueuedAction],
      }, PROJECT_ID, OWNER);

      expect(gate.state).toBe('unknown');
    }
  });

  it('ignores malformed structural rows already attributed to another owner', () => {
    const gate = resolveStructuralQueueWriteGate({
      getProjectPendingWriteState: () => 'pending',
      getPendingActionsForProject: () => [
        keepChildrenAction({ owner: 'owner-b', keepChildren: 'corrupt' }),
      ],
    }, PROJECT_ID, OWNER);

    expect(gate.state).toBe('clear');
  });

  it('fences both observed scopes when the envelope and plan project contradict', () => {
    const action = keepChildrenAction();
    const payload = action.payload as unknown as Record<string, unknown>;
    (payload.structureKeepChildren as Record<string, unknown>).projectId = 'project-b';
    const gateA = resolveStructuralQueueWriteGate({
      getProjectPendingWriteState: () => 'pending',
      getPendingActionsForProject: () => [action],
    }, PROJECT_ID, OWNER);
    const gateB = resolveStructuralQueueWriteGate({
      getProjectPendingWriteState: () => 'pending',
      getPendingActionsForProject: () => [action],
    }, 'project-b', OWNER);
    const gateC = resolveStructuralQueueWriteGate({
      getProjectPendingWriteState: () => 'pending',
      getPendingActionsForProject: () => [],
    }, 'project-c', OWNER);

    expect(gateA.state).toBe('fenced');
    expect(gateB.state).toBe('fenced');
    expect(isQueuedEntityWriteFenced(gateA, { taskId: MEMBER_TASK })).toBe(true);
    expect(isQueuedEntityWriteFenced(gateB, { taskId: MEMBER_TASK })).toBe(true);
    expect(gateC.state).toBe('clear');
  });

  it('falls back to the pending list on legacy queue facades without the state API', () => {
    expect(resolveStructuralQueueWriteGate({
      getPendingActionsForProject: () => [],
    }, PROJECT_ID, OWNER).state).toBe('clear');

    expect(resolveStructuralQueueWriteGate({
      getPendingActionsForProject: () => [keepChildrenAction()],
    }, PROJECT_ID, OWNER).state).toBe('fenced');

    expect(resolveStructuralQueueWriteGate({}, PROJECT_ID, OWNER).state).toBe('unknown');
  });

  it('treats keep-children, restore and root-only restore payloads as settlement actions', () => {
    expect(isStructuralSettlementPayload({ structureKeepChildren: {} })).toBe(true);
    expect(isStructuralSettlementPayload({ structureRestore: {} })).toBe(true);
    expect(isStructuralSettlementPayload({ structureTaskOnlyRestore: {} })).toBe(true);
    expect(isStructuralSettlementPayload({ task: {} })).toBe(false);
  });
});