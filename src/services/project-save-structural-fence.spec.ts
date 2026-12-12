import { describe, expect, it } from 'vitest';

import type { ProjectSaveWritePlan, QueuedAction } from './action-queue.types';
import {
  applyStructuralFenceToSavePlan,
  applyStructuralFenceToWritePlan,
  collectStructuralFenceFootprint,
  hasStructuralFence,
  hasUnknownStructuralCoverage,
  isConnectionFenced,
  isTaskFenced,
} from './project-save-structural-fence';

const PROJECT_ID = 'project-1';
const OWNER = 'user-1';
const ROOT_TASK = '11111111-1111-4111-8111-111111111111';
const CHILD_TASK = '22222222-2222-4222-8222-222222222222';
const UNRELATED_TASK = '33333333-3333-4333-8333-333333333333';
const MANIFEST_CONNECTION = '44444444-4444-4444-8444-444444444444';
const UNRELATED_CONNECTION = '55555555-5555-4555-8555-555555555555';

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

function createKeepChildrenDeleteAction(overrides: Partial<QueuedAction> = {}): QueuedAction {
  return {
    id: 'action-keep-children',
    operationId: 'operation-keep-children',
    type: 'delete',
    entityType: 'task',
    entityId: ROOT_TASK,
    payload: {
      taskId: ROOT_TASK,
      projectId: PROJECT_ID,
      sourceUserId: OWNER,
      structureKeepChildren: {
        version: 1,
        kind: 'keep-children',
        projectId: PROJECT_ID,
        deletedTaskId: ROOT_TASK,
        members: [
          { taskId: ROOT_TASK, pre: planValues, post: { ...planValues, deletedAt: '2026-12-12T00:00:00.000Z' } },
          { taskId: CHILD_TASK, pre: { ...planValues, parentId: ROOT_TASK }, post: planValues },
        ],
        connectionIds: [MANIFEST_CONNECTION],
      },
    },
    timestamp: Date.now(),
    retryCount: 0,
    syncState: 'pending_sync',
    ...overrides,
  } as QueuedAction;
}

function createRestoreAction(overrides: Partial<QueuedAction> = {}): QueuedAction {
  return {
    id: 'action-restore',
    operationId: 'operation-restore',
    type: 'update',
    entityType: 'task',
    entityId: ROOT_TASK,
    payload: {
      task: { id: ROOT_TASK },
      projectId: PROJECT_ID,
      sourceUserId: OWNER,
      structureRestore: {
        version: 1,
        kind: 'keep-children-restore',
        projectId: PROJECT_ID,
        deletedTaskId: ROOT_TASK,
        operationId: 'operation-keep-children',
        members: [
          { taskId: ROOT_TASK, pre: { ...planValues, deletedAt: '2026-12-12T00:00:00.000Z' }, post: planValues },
        ],
        connectionIds: [MANIFEST_CONNECTION],
        connections: [{ id: MANIFEST_CONNECTION, deletedAt: '2026-12-12T00:00:00.000Z' }],
      },
    },
    timestamp: Date.now(),
    retryCount: 0,
    syncState: 'pending_sync',
    ...overrides,
  } as QueuedAction;
}

function createWritePlan(overrides: Partial<ProjectSaveWritePlan> = {}): ProjectSaveWritePlan {
  return {
    taskUpsertIds: [ROOT_TASK, CHILD_TASK, UNRELATED_TASK],
    taskDeleteIds: [ROOT_TASK],
    connectionUpsertIds: [MANIFEST_CONNECTION, UNRELATED_CONNECTION],
    connectionDeleteIds: [MANIFEST_CONNECTION],
    taskWriteIntents: {
      [ROOT_TASK]: 'task_full_upsert',
      [CHILD_TASK]: 'task_text_update',
      [UNRELATED_TASK]: 'task_full_upsert',
    },
    ...overrides,
  };
}

function keepChildrenPayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    taskId: ROOT_TASK,
    projectId: PROJECT_ID,
    sourceUserId: OWNER,
    structureKeepChildren: {
      version: 1,
      kind: 'keep-children',
      projectId: PROJECT_ID,
      deletedTaskId: ROOT_TASK,
      members: [
        { taskId: ROOT_TASK, pre: planValues, post: planValues },
        { taskId: CHILD_TASK, pre: planValues, post: planValues },
      ],
      connectionIds: [MANIFEST_CONNECTION],
    },
    ...overrides,
  };
}

function keepChildrenPayloadWithScopes(
  envelopeProjectId: unknown,
  planProjectId: unknown,
): Record<string, unknown> {
  const payload = keepChildrenPayload({ projectId: envelopeProjectId });
  (payload.structureKeepChildren as Record<string, unknown>).projectId = planProjectId;
  return payload;
}

function actionWithPayload(payload: Record<string, unknown>): QueuedAction {
  return {
    id: 'action-ownerless',
    operationId: 'operation-ownerless',
    type: 'delete',
    entityType: 'task',
    entityId: ROOT_TASK,
    payload,
    timestamp: Date.now(),
    retryCount: 0,
    syncState: 'pending_sync',
  } as unknown as QueuedAction;
}

describe('project save structural fence', () => {
  it('collects exact keep-children member tasks and manifest connections for the same owner/project', () => {
    const fence = collectStructuralFenceFootprint(
      [createKeepChildrenDeleteAction()],
      { userId: OWNER, projectId: PROJECT_ID },
    );

    expect([...fence.taskIds].sort()).toEqual([ROOT_TASK, CHILD_TASK].sort());
    expect([...fence.connectionIds]).toEqual([MANIFEST_CONNECTION]);
    expect(hasUnknownStructuralCoverage(fence)).toBe(false);
    expect(isTaskFenced(fence, CHILD_TASK)).toBe(true);
    expect(isTaskFenced(fence, UNRELATED_TASK)).toBe(false);
    expect(isConnectionFenced(fence, MANIFEST_CONNECTION)).toBe(true);
  });

  it('collects restore plan members and connection preimages', () => {
    const fence = collectStructuralFenceFootprint(
      [createRestoreAction()],
      { userId: OWNER, projectId: PROJECT_ID },
    );

    expect(hasUnknownStructuralCoverage(fence)).toBe(false);
    expect(isTaskFenced(fence, ROOT_TASK)).toBe(true);
    expect(isConnectionFenced(fence, MANIFEST_CONNECTION)).toBe(true);
  });

  it('collects root-only restore bindings', () => {
    const fence = collectStructuralFenceFootprint([
      createRestoreAction({
        payload: {
          task: { id: ROOT_TASK },
          projectId: PROJECT_ID,
          sourceUserId: OWNER,
          structureTaskOnlyRestore: {
            operationId: 'operation-keep-children',
            deletedTaskId: ROOT_TASK,
            expectedDeletedAt: '2026-12-12T00:00:00.000Z',
          },
        },
      } as Partial<QueuedAction>),
    ], { userId: OWNER, projectId: PROJECT_ID });

    expect(isTaskFenced(fence, ROOT_TASK)).toBe(true);
    expect(fence.connectionIds.size).toBe(0);
  });

  it('ignores foreign owners, other projects, and non-structural task actions', () => {
    const foreignOwner = collectStructuralFenceFootprint(
      [createKeepChildrenDeleteAction({ payload: { ...createKeepChildrenDeleteAction().payload, sourceUserId: 'user-2' } } as Partial<QueuedAction>)],
      { userId: OWNER, projectId: PROJECT_ID },
    );
    const basePayload = createKeepChildrenDeleteAction().payload as unknown as {
      structureKeepChildren: Record<string, unknown>;
    } & Record<string, unknown>;
    const otherProject = collectStructuralFenceFootprint(
      [createKeepChildrenDeleteAction({
        payload: {
          ...basePayload,
          projectId: 'project-2',
          structureKeepChildren: { ...basePayload.structureKeepChildren, projectId: 'project-2' },
        },
      } as Partial<QueuedAction>)],
      { userId: OWNER, projectId: PROJECT_ID },
    );
    const plainTaskUpdate = collectStructuralFenceFootprint([
      createKeepChildrenDeleteAction({
        payload: { task: { id: ROOT_TASK }, projectId: PROJECT_ID, sourceUserId: OWNER },
      } as Partial<QueuedAction>),
    ], { userId: OWNER, projectId: PROJECT_ID });

    expect(hasStructuralFence(foreignOwner)).toBe(false);
    expect(hasStructuralFence(otherProject)).toBe(false);
    expect(hasStructuralFence(plainTaskUpdate)).toBe(false);
  });

  it('blocks ordinary mirror upserts and deletes on fenced ids while preserving unrelated entities', () => {
    const fence = collectStructuralFenceFootprint(
      [createKeepChildrenDeleteAction()],
      { userId: OWNER, projectId: PROJECT_ID },
    );

    const applied = applyStructuralFenceToWritePlan(createWritePlan(), fence);

    expect(applied.plan.taskUpsertIds).toEqual([UNRELATED_TASK]);
    expect(applied.plan.taskDeleteIds).toEqual([]);
    expect(applied.plan.connectionUpsertIds).toEqual([UNRELATED_CONNECTION]);
    expect(applied.plan.connectionDeleteIds).toEqual([]);
    expect(applied.plan.taskWriteIntents).toEqual({ [UNRELATED_TASK]: 'task_full_upsert' });
    expect(applied.blockedTaskIds.sort()).toEqual([ROOT_TASK, CHILD_TASK].sort());
    expect(applied.blockedConnectionIds).toEqual([MANIFEST_CONNECTION]);
  });

  it('blocks plan-level deletes for fenced tasks and connections', () => {
    const fence = collectStructuralFenceFootprint(
      [createKeepChildrenDeleteAction()],
      { userId: OWNER, projectId: PROJECT_ID },
    );

    const applied = applyStructuralFenceToSavePlan({
      taskUpsertIds: [UNRELATED_TASK],
      taskDeleteIds: [ROOT_TASK, UNRELATED_TASK],
      connectionUpsertIds: [UNRELATED_CONNECTION],
      connectionDeleteIds: [MANIFEST_CONNECTION, UNRELATED_CONNECTION],
    }, fence);

    expect(applied.plan.taskUpsertIds).toEqual([UNRELATED_TASK]);
    expect(applied.plan.taskDeleteIds).toEqual([UNRELATED_TASK]);
    expect(applied.plan.connectionUpsertIds).toEqual([UNRELATED_CONNECTION]);
    expect(applied.plan.connectionDeleteIds).toEqual([UNRELATED_CONNECTION]);
    expect(applied.blockedTaskIds).toEqual([ROOT_TASK]);
    expect(applied.blockedConnectionIds).toEqual([MANIFEST_CONNECTION]);
  });

  it('leaves the plan untouched when no structural operation is pending', () => {
    const plan = createWritePlan();
    const applied = applyStructuralFenceToWritePlan(plan, collectStructuralFenceFootprint([], {
      userId: OWNER,
      projectId: PROJECT_ID,
    }));

    expect(applied.plan).toBe(plan);
    expect(applied.blockedTaskIds).toEqual([]);
    expect(applied.blockedConnectionIds).toEqual([]);
  });

  it('fences evidenced ids of an owner-less legacy plan without fabricating ownership', () => {
    const fence = collectStructuralFenceFootprint(
      [actionWithPayload(keepChildrenPayload({ sourceUserId: undefined }))],
      { userId: OWNER, projectId: PROJECT_ID },
    );

    expect(fence.hasUnresolvedOwner).toBe(true);
    expect(hasUnknownStructuralCoverage(fence)).toBe(false);
    expect(isTaskFenced(fence, ROOT_TASK)).toBe(true);
    expect(isTaskFenced(fence, CHILD_TASK)).toBe(true);
    expect(isConnectionFenced(fence, MANIFEST_CONNECTION)).toBe(true);
    expect(isTaskFenced(fence, UNRELATED_TASK)).toBe(false);
  });

  it('treats blank owner evidence as unresolved instead of matching the scope owner', () => {
    for (const sourceUserId of ['', '   ', null]) {
      const fence = collectStructuralFenceFootprint(
        [actionWithPayload(keepChildrenPayload({ sourceUserId }))],
        { userId: OWNER, projectId: PROJECT_ID },
      );

      expect(fence.hasUnresolvedOwner).toBe(true);
      expect(hasUnknownStructuralCoverage(fence)).toBe(false);
      expect(isTaskFenced(fence, CHILD_TASK)).toBe(true);
    }
  });

  it('keeps valid structural evidence when a malformed row is mixed in', () => {
    const fence = collectStructuralFenceFootprint([
      actionWithPayload(keepChildrenPayload({
        structureKeepChildren: 'corrupt',
      })),
      actionWithPayload(keepChildrenPayload()),
    ], { userId: OWNER, projectId: PROJECT_ID });

    expect(hasUnknownStructuralCoverage(fence)).toBe(true);
    expect(fence.taskIds.has(CHILD_TASK)).toBe(true);
    expect(fence.connectionIds.has(MANIFEST_CONNECTION)).toBe(true);
    expect(isTaskFenced(fence, UNRELATED_TASK)).toBe(true);
  });

  it('fails closed when required structural plan fields are missing or invalid', () => {
    const base = keepChildrenPayload();
    const validPlan = base.structureKeepChildren as Record<string, unknown>;
    const invalidPlans: unknown[] = [
      {},
      { ...validPlan, version: 2 },
      { ...validPlan, kind: 'keep-children-restore' },
      { ...validPlan, deletedTaskId: undefined },
      { ...validPlan, members: [] },
      { ...validPlan, members: [{ taskId: ROOT_TASK }] },
      { ...validPlan, connectionIds: undefined },
      { ...validPlan, connectionIds: [42] },
    ];
    for (const plan of invalidPlans) {
      const fence = collectStructuralFenceFootprint(
        [actionWithPayload(keepChildrenPayload({ structureKeepChildren: plan }))],
        { userId: OWNER, projectId: PROJECT_ID },
      );
      expect(hasUnknownStructuralCoverage(fence)).toBe(true);
      expect(isTaskFenced(fence, UNRELATED_TASK)).toBe(true);
    }
  });

  it('fails closed for incomplete restore and root-only recovery plans', () => {
    const restore = createRestoreAction().payload as unknown as Record<string, unknown>;
    const restorePlan = restore['structureRestore'] as Record<string, unknown>;
    const invalidRestorePlans: unknown[] = [
      { ...restorePlan, operationId: undefined },
      { ...restorePlan, members: [] },
      { ...restorePlan, connections: [{ id: MANIFEST_CONNECTION }] },
      { ...restorePlan, localStructureRevisions: { [ROOT_TASK]: '' } },
    ];
    for (const plan of invalidRestorePlans) {
      const fence = collectStructuralFenceFootprint(
        [actionWithPayload({ ...restore, structureRestore: plan })],
        { userId: OWNER, projectId: PROJECT_ID },
      );
      expect(hasUnknownStructuralCoverage(fence)).toBe(true);
    }
    const taskOnlyRestore = { operationId: 'operation-keep-children', deletedTaskId: ROOT_TASK };
    const fence = collectStructuralFenceFootprint(
      [actionWithPayload({
        task: { id: ROOT_TASK }, projectId: PROJECT_ID, sourceUserId: OWNER, structureTaskOnlyRestore: taskOnlyRestore,
      })],
      { userId: OWNER, projectId: PROJECT_ID },
    );
    expect(hasUnknownStructuralCoverage(fence)).toBe(true);
  });

  it('does not throw on malformed arrays and keeps root entity evidence', () => {
    const fence = collectStructuralFenceFootprint([
      actionWithPayload(keepChildrenPayload({
        structureKeepChildren: {
          version: 1,
          kind: 'keep-children',
          projectId: PROJECT_ID,
          deletedTaskId: ROOT_TASK,
          members: { bad: true },
          connectionIds: [42],
        },
      })),
    ], { userId: OWNER, projectId: PROJECT_ID });

    expect(hasUnknownStructuralCoverage(fence)).toBe(true);
    expect(fence.taskIds.has(ROOT_TASK)).toBe(true);
  });

  it('treats missing, blank or non-string project evidence as unknown coverage when no scope is provable', () => {
    const payloads = [
      keepChildrenPayloadWithScopes(undefined, undefined),
      keepChildrenPayloadWithScopes(null, null),
      keepChildrenPayloadWithScopes('', ''),
      keepChildrenPayloadWithScopes('   ', '   '),
      keepChildrenPayloadWithScopes(42, 42),
      keepChildrenPayloadWithScopes({}, {}),
    ];
    for (const payload of payloads) {
      const fence = collectStructuralFenceFootprint(
        [actionWithPayload(payload)],
        { userId: OWNER, projectId: PROJECT_ID },
      );

      expect(hasUnknownStructuralCoverage(fence)).toBe(true);
      expect(isTaskFenced(fence, UNRELATED_TASK)).toBe(true);
    }
  });

  it('ignores malformed structural rows already attributed to another owner', () => {
    const fence = collectStructuralFenceFootprint([
      actionWithPayload(keepChildrenPayload({ sourceUserId: 'user-2', structureKeepChildren: 'corrupt' })),
      actionWithPayload(keepChildrenPayload({ sourceUserId: 'user-2', projectId: 'project-2' })),
      actionWithPayload(keepChildrenPayload({ sourceUserId: 'user-2', projectId: ' project-2 ' })),
    ], { userId: OWNER, projectId: PROJECT_ID });

    expect(hasStructuralFence(fence)).toBe(false);
    expect(hasUnknownStructuralCoverage(fence)).toBe(false);
  });

  it('blocks every plan id when structural coverage is unknown', () => {
    const fence = collectStructuralFenceFootprint([
      actionWithPayload(keepChildrenPayload({ structureKeepChildren: 'corrupt' })),
    ], { userId: OWNER, projectId: PROJECT_ID });

    const applied = applyStructuralFenceToWritePlan(createWritePlan(), fence);

    expect(applied.plan.taskUpsertIds).toEqual([]);
    expect(applied.plan.taskDeleteIds).toEqual([]);
    expect(applied.plan.connectionUpsertIds).toEqual([]);
    expect(applied.plan.connectionDeleteIds).toEqual([]);
    expect(applied.plan.taskWriteIntents).toEqual({});
    expect(applied.blockedTaskIds.sort()).toEqual([ROOT_TASK, CHILD_TASK, UNRELATED_TASK].sort());
    expect(applied.blockedConnectionIds.sort()).toEqual([MANIFEST_CONNECTION, UNRELATED_CONNECTION].sort());
  });

  it('covers both observed scopes when the envelope and plan project contradict', () => {
    const action = actionWithPayload(keepChildrenPayloadWithScopes('project-1', 'project-2'));
    const first = collectStructuralFenceFootprint([action], { userId: OWNER, projectId: 'project-1' });
    const second = collectStructuralFenceFootprint([action], { userId: OWNER, projectId: 'project-2' });
    const unrelated = collectStructuralFenceFootprint([action], { userId: OWNER, projectId: 'project-3' });

    expect(hasUnknownStructuralCoverage(first)).toBe(false);
    expect(first.taskIds.has(CHILD_TASK)).toBe(true);
    expect(second.taskIds.has(CHILD_TASK)).toBe(true);
    expect(hasStructuralFence(unrelated)).toBe(false);
  });

  it('uses the plan scope when the envelope project identity is unusable', () => {
    for (const envelopeProjectId of [undefined, null, '', '   ', 42, {}]) {
      const action = actionWithPayload(keepChildrenPayloadWithScopes(envelopeProjectId, 'project-1'));
      const inScope = collectStructuralFenceFootprint([action], { userId: OWNER, projectId: 'project-1' });
      const unrelated = collectStructuralFenceFootprint([action], { userId: OWNER, projectId: 'project-2' });

      expect(hasUnknownStructuralCoverage(inScope)).toBe(false);
      expect(isTaskFenced(inScope, CHILD_TASK)).toBe(true);
      expect(hasStructuralFence(unrelated)).toBe(false);
    }
  });

  it('fails closed when neither envelope nor plan provides a valid scope', () => {
    const action = actionWithPayload(keepChildrenPayloadWithScopes('', 42));
    const fence = collectStructuralFenceFootprint([action], { userId: OWNER, projectId: PROJECT_ID });

    expect(hasUnknownStructuralCoverage(fence)).toBe(true);
  });
});