import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Task } from '../models';
import { ParkingDeltaSyncController } from './parking-delta-sync.controller';

function setup(save: () => Promise<void>) {
  let cursor: string | null = 'prior-cursor';
  const task: Task = {
    id: crypto.randomUUID(), title: 'Parked evidence', content: '', stage: null,
    parentId: null, order: 0, rank: 0, status: 'active', x: 0, y: 0,
    displayId: '1', createdDate: '2026-12-06', updatedAt: '2026-12-06T00:00:00Z',
    parkingMeta: { state: 'parked', parkedAt: '2026-12-06T00:00:00Z',
      lastVisitedAt: '2026-12-06T00:00:00Z', contextSnapshot: null, reminder: null, pinned: false },
  };
  const pull = vi.fn(async (_cursor: string | null, _taskIds: string[], _projectIds: string[]) => ({ entries: [{ task, projectId: 'project-a' }],
    removedTasks: [], removedTaskIds: [], nextCursor: 'next-cursor', isComplete: true }));
  const saveCache = vi.fn(save);
  const controller = new ParkingDeltaSyncController({
    logger: { debug: vi.fn(), warn: vi.fn() }, isDestroyed: () => false,
    currentUserId: () => 'owner-a', knownParkedTaskIds: () => [task.id],
    activeProjectIds: () => ['project-a'], pullParkedTasksDelta: pull,
    getTask: () => task, setTask: vi.fn(), parkedTasks: () => [task],
    findProjectId: () => 'project-a', saveParkedTasksCache: saveCache,
    getParkedCursor: () => cursor, setParkedCursor: next => { cursor = next; },
    getRecoveryTimer: () => null, setRecoveryTimer: vi.fn(),
  });
  controller.restoreOwnerScopedCursor('owner-a', cursor);
  return { controller, pull, saveCache, cursor: () => cursor };
}

type ParkedDelta = {
  entries: Array<{ task: Task; projectId: string }>;
  removedTasks: Array<{ taskId: string; updatedAt: string | null }>;
  removedTaskIds: string[];
  nextCursor: string | null;
  isComplete: boolean;
};

function createParkedTask(id: string): Task {
  return {
    id, title: id, content: '', stage: null, parentId: null, order: 0, rank: 0,
    status: 'active', x: 0, y: 0, displayId: id, createdDate: '2026-12-06',
    updatedAt: '2026-12-06T00:00:00Z',
    parkingMeta: { state: 'parked', parkedAt: '2026-12-06T00:00:00Z',
      lastVisitedAt: '2026-12-06T00:00:00Z', contextSnapshot: null, reminder: null, pinned: false },
  };
}

function createDurabilityController(overrides: {
  currentUserId?: () => string | null;
  getCursor: () => string | null;
  setCursor: (cursor: string | null) => void;
  saveParkedTasksCache: ConstructorParameters<typeof ParkingDeltaSyncController>[0]['saveParkedTasksCache'];
  pull?: ConstructorParameters<typeof ParkingDeltaSyncController>[0]['pullParkedTasksDelta'];
  pullResults?: ParkedDelta[];
  setTask?: (task: Task, projectId: string) => void;
  parkedTasks?: () => Task[];
  findProjectId?: (taskId: string) => string | null;
}): ParkingDeltaSyncController {
  const pending = [...(overrides.pullResults ?? [])];
  const pull = overrides.pull ?? vi.fn(async () => pending.shift() ?? {
    entries: [], removedTasks: [], removedTaskIds: [], nextCursor: overrides.getCursor(), isComplete: false,
  });
  return new ParkingDeltaSyncController({
    logger: { debug: vi.fn(), warn: vi.fn() }, isDestroyed: () => false,
    currentUserId: overrides.currentUserId ?? (() => 'owner-a'),
    knownParkedTaskIds: () => [],
    activeProjectIds: () => ['project-a'],
    pullParkedTasksDelta: pull,
    getTask: () => undefined,
    setTask: overrides.setTask ?? vi.fn(),
    parkedTasks: overrides.parkedTasks ?? (() => []),
    findProjectId: overrides.findProjectId ?? (() => null),
    saveParkedTasksCache: overrides.saveParkedTasksCache,
    getParkedCursor: overrides.getCursor,
    setParkedCursor: overrides.setCursor,
    getRecoveryTimer: () => null,
    setRecoveryTimer: vi.fn(),
  });
}

describe('Parked delta durable cursor boundary', () => {
  beforeEach(() => localStorage.clear());

  it('keeps the previous cursor until the matching cache save is acknowledged', async () => {
    let acknowledge!: () => void;
    const pending = new Promise<void>(resolve => { acknowledge = resolve; });
    const fixture = setup(() => pending);
    const sync = fixture.controller.syncParkedDelta();
    await vi.waitFor(() => expect(fixture.saveCache).toHaveBeenCalledOnce());
    const whileSaving = fixture.cursor();
    acknowledge();
    await sync;
    expect(whileSaving).toBe('prior-cursor');
    expect(fixture.cursor()).toBe('next-cursor');
  });

  it('does not skip a failed durable page on the next incremental pull', async () => {
    const fixture = setup(async () => { throw new Error('synthetic cache abort'); });
    await fixture.controller.syncParkedDelta().catch(() => undefined);
    const afterFailure = fixture.cursor();
    await fixture.controller.syncParkedDelta().catch(() => undefined);
    expect(afterFailure).toBe('prior-cursor');
    expect(fixture.pull.mock.calls[1]?.[0]).toBe('prior-cursor');
  });

  it('checkpoints a cursor-only page without a page body', async () => {
    let cursor: string | null = 'prior-cursor';
    const saveCache = vi.fn(async () => ({ status: 'saved' as const, cursor: 'next-cursor' }));
    const pull = vi.fn(async (_cursor: string | null) => ({
      entries: [], removedTasks: [], removedTaskIds: [],
      nextCursor: 'next-cursor', isComplete: false,
    }));
    const controller = new ParkingDeltaSyncController({
      logger: { debug: vi.fn(), warn: vi.fn() }, isDestroyed: () => false,
      currentUserId: () => 'owner-a', knownParkedTaskIds: () => [],
      activeProjectIds: () => ['project-a'], pullParkedTasksDelta: pull,
      getTask: () => undefined, setTask: vi.fn(), parkedTasks: () => [],
      findProjectId: () => null, saveParkedTasksCache: saveCache,
      getParkedCursor: () => cursor, setParkedCursor: next => { cursor = next; },
      getRecoveryTimer: () => null, setRecoveryTimer: vi.fn(),
    });
    controller.restoreOwnerScopedCursor('owner-a', cursor);

    await controller.syncParkedDelta();

    expect(saveCache).toHaveBeenCalledWith('owner-a', { entries: [], cursor: 'next-cursor' },
      expect.objectContaining({ isCurrent: expect.any(Function) }));
    expect(cursor).toBe('next-cursor');
  });

  it('keeps the previous cursor when the durable save reports a fence', async () => {
    let cursor: string | null = 'prior-cursor';
    const saveCache = vi.fn(async () => ({ status: 'skipped' as const, reason: 'fence' as const }));
    const controller = createDurabilityController({
      getCursor: () => cursor,
      setCursor: next => { cursor = next; },
      saveParkedTasksCache: saveCache,
      pullResults: [{ entries: [], removedTasks: [], removedTaskIds: [], nextCursor: 'next-cursor', isComplete: false }],
    });
    controller.restoreOwnerScopedCursor('owner-a', cursor);

    await controller.syncParkedDelta();

    expect(cursor).toBe('prior-cursor');
  });

  it('does not apply or save a superseded overlapping pull', async () => {
    const task = createParkedTask('overlap-task');
    let resolveOld!: (value: ParkedDelta) => void;
    let resolveLatest!: (value: ParkedDelta) => void;
    const oldPull = new Promise<ParkedDelta>(resolve => { resolveOld = resolve; });
    const latestPull = new Promise<ParkedDelta>(resolve => { resolveLatest = resolve; });
    const saveCache = vi.fn(async () => ({ status: 'saved' as const, cursor: 'latest-cursor' }));
    const pull = vi.fn()
      .mockReturnValueOnce(oldPull)
      .mockReturnValueOnce(latestPull);
    let cursor: string | null = 'prior-cursor';
    const setTask = vi.fn();
    const controller = createDurabilityController({
      getCursor: () => cursor,
      setCursor: next => { cursor = next; },
      saveParkedTasksCache: saveCache,
      pull,
      setTask,
      parkedTasks: () => [task],
      findProjectId: () => 'project-a',
    });
    controller.restoreOwnerScopedCursor('owner-a', cursor);

    const oldSync = controller.syncParkedDelta();
    const latestSync = controller.syncParkedDelta();
    resolveLatest({ entries: [{ task, projectId: 'project-a' }], removedTasks: [], removedTaskIds: [],
      nextCursor: 'latest-cursor', isComplete: false });
    await latestSync;
    resolveOld({ entries: [{ task: { ...task, id: 'stale-task' }, projectId: 'project-a' }],
      removedTasks: [], removedTaskIds: [], nextCursor: 'stale-cursor', isComplete: false });
    await oldSync;

    expect(saveCache).toHaveBeenCalledTimes(1);
    expect(saveCache).toHaveBeenCalledWith('owner-a',
      expect.objectContaining({ cursor: 'latest-cursor' }),
      expect.objectContaining({ isCurrent: expect.any(Function) }));
    expect(cursor).toBe('latest-cursor');
  });

  it('does not advance the owner cursor when the owner changes during the save', async () => {
    let ownerUserId = 'owner-a';
    let cursor: string | null = 'prior-cursor';
    let releaseSave!: () => void;
    const pending = new Promise<void>(resolve => { releaseSave = resolve; });
    const saveCache = vi.fn(async (_owner: string, _snapshot: unknown, options?: { isCurrent?: () => boolean }) => {
      await pending;
      return options?.isCurrent?.() ? { status: 'saved' as const, cursor: 'next-cursor' }
        : { status: 'skipped' as const, reason: 'fence' as const };
    });
    const controller = createDurabilityController({
      currentUserId: () => ownerUserId,
      getCursor: () => cursor,
      setCursor: next => { cursor = next; },
      saveParkedTasksCache: saveCache,
      pullResults: [{ entries: [], removedTasks: [], removedTaskIds: [], nextCursor: 'next-cursor', isComplete: false }],
    });
    controller.restoreOwnerScopedCursor('owner-a', cursor);

    const sync = controller.syncParkedDelta();
    await vi.waitFor(() => expect(saveCache).toHaveBeenCalledOnce());
    ownerUserId = 'owner-b';
    releaseSave();
    await sync;

    expect(cursor).toBe('prior-cursor');
  });

  it('does not let an old owner-A save overwrite a newer owner-A generation (ABA)', async () => {
    let ownerUserId = 'owner-a';
    let cursor: string | null = 'prior-cursor';
    let releaseOld!: () => void;
    const oldPending = new Promise<void>(resolve => { releaseOld = resolve; });
    let saveCall = 0;
    const saveCache = vi.fn(async (_owner: string, snapshot: { cursor: string | null },
      options?: { isCurrent?: () => boolean }) => {
      saveCall += 1;
      if (saveCall === 1) await oldPending;
      return options?.isCurrent?.()
        ? { status: 'saved' as const, cursor: snapshot.cursor }
        : { status: 'skipped' as const, reason: 'fence' as const };
    });
    const controller = createDurabilityController({
      currentUserId: () => ownerUserId,
      getCursor: () => cursor,
      setCursor: next => { cursor = next; },
      saveParkedTasksCache: saveCache,
      pullResults: [
        { entries: [], removedTasks: [], removedTaskIds: [], nextCursor: 'owner-a-gen1-cursor', isComplete: false },
        { entries: [], removedTasks: [], removedTaskIds: [], nextCursor: 'owner-b-cursor', isComplete: false },
        { entries: [], removedTasks: [], removedTaskIds: [], nextCursor: 'owner-a-gen3-cursor', isComplete: false },
      ],
    });
    controller.restoreOwnerScopedCursor('owner-a', cursor);

    const oldSync = controller.syncParkedDelta();
    await vi.waitFor(() => expect(saveCache).toHaveBeenCalledTimes(1));

    controller.resetSession();
    ownerUserId = 'owner-b';
    cursor = null;
    await controller.syncParkedDelta();

    controller.resetSession();
    ownerUserId = 'owner-a';
    cursor = null;
    await controller.syncParkedDelta();

    releaseOld();
    await oldSync;

    expect(cursor).toBe('owner-a-gen3-cursor');
    expect(saveCache).toHaveBeenCalledTimes(3);
  });

  it('rejects instead of reporting success when the durable save fails', async () => {
    let cursor: string | null = 'prior-cursor';
    const error = new Error('synthetic durable abort');
    const controller = createDurabilityController({
      getCursor: () => cursor,
      setCursor: next => { cursor = next; },
      saveParkedTasksCache: vi.fn(async () => { throw error; }),
      pullResults: [{ entries: [], removedTasks: [], removedTaskIds: [], nextCursor: 'next-cursor', isComplete: false }],
    });
    controller.restoreOwnerScopedCursor('owner-a', cursor);

    await expect(controller.syncParkedDelta()).rejects.toBe(error);
    expect(cursor).toBe('prior-cursor');
  });

  it('saves the candidate page and cursor together on successful completion', async () => {
    const fixture = setup(async () => undefined);
    await fixture.controller.syncParkedDelta();
    expect(fixture.saveCache).toHaveBeenCalledWith('owner-a', {
      entries: expect.arrayContaining([expect.objectContaining({ projectId: 'project-a' })]),
      cursor: 'next-cursor',
    }, expect.objectContaining({ isCurrent: expect.any(Function) }));
    expect(fixture.cursor()).toBe('next-cursor');
  });
});
