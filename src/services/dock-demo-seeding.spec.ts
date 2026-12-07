import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { signal } from '@angular/core';
import type { DockEntry } from '../models/parking-dock';
let DockEngineService: typeof import('./dock-engine.service').DockEngineService;
import { DEMO_PROJECT_FIXTURE, DEMO_PRIMARY_TASK_FIXTURE, DEMO_BACKUP_TASK_FIXTURE, getDemoFixtureId, markDemoFixtureSeeded, hasSeededDemoFixture } from '../utils/demo-fixture-manifest';

vi.mock('../utils/demo-workspace-origin', () => ({ isDevelopmentDemoWorkspace: () => true }));

function context() {
  const projectId = getDemoFixtureId(DEMO_PROJECT_FIXTURE)!;
  const primaryId = getDemoFixtureId(DEMO_PRIMARY_TASK_FIXTURE)!;
  const backupId = getDemoFixtureId(DEMO_BACKUP_TASK_FIXTURE)!;
  const unrelatedId = crypto.randomUUID();
  markDemoFixtureSeeded(DEMO_PROJECT_FIXTURE);
  const tasks = [unrelatedId, backupId, primaryId].map(id => ({ id, title: 'renamed', content: 'edited', status: 'active', expected_minutes: 25 }));
  return {
    primaryId, backupId, unrelatedId,
    auth: { currentUserId: () => 'local-user' },
    restoringSnapshot: () => false,
    demoEnsureInFlight: false,
    demoEnsureGeneration: 0,
    currentSnapshotUserId: null as string | null,
    entries: signal<DockEntry[]>([]),
    muteWaitTone: () => false,
    rebalanceAutoZones: vi.fn(),
    persistDockSnapshotNow: vi.fn(async () => true),
    snapshotManager: { reset: vi.fn() },
    projectState: {
      getProjectWithCurrentData: vi.fn(() => ({ id: projectId, name: 'renamed project', tasks })),
      captureActiveProjectOwner: () => ({ projectId, generation: 1 }),
      isActiveProjectOwnerCurrent: (ticket: { projectId: string; generation: number }) => ticket.projectId === projectId && ticket.generation === 1,
    },
    dockTask: vi.fn(async (_id: string, _lane: string, _options: unknown) => true),
    dockExpanded: { set: vi.fn() },
  };
}

describe('Dock stable development samples', () => {
  beforeAll(async () => {
    vi.resetModules();
    vi.doMock('../utils/demo-workspace-origin', () => ({ isDevelopmentDemoWorkspace: () => true }));
    ({ DockEngineService } = await import('./dock-engine.service'));
  }, 10000);
  beforeEach(() => {
    localStorage.removeItem('nanoflow.demo-fixtures.v1');
    vi.spyOn(crypto, 'randomUUID').mockImplementation(() => randomUUID());
  });
  afterEach(() => {
    vi.doUnmock('../utils/demo-workspace-origin');
    vi.restoreAllMocks();
    vi.resetModules();
    localStorage.removeItem('nanoflow.demo-fixtures.v1');
  });

  it('docks only manifest identities after rename and reorder, not the first arbitrary tasks', async () => {
    const ctx = context();
    await DockEngineService.prototype.ensureDefaultDemoEntries.call(ctx as never);
    expect(ctx.dockTask.mock.calls.map(call => call[0])).toEqual([ctx.primaryId, ctx.backupId]);
    expect(ctx.dockExpanded.set).toHaveBeenCalledWith(true);
  });

  it('does not recreate user-removed cards after seeded receipts survive a reload', async () => {
    const ctx = context();
    await DockEngineService.prototype.ensureDefaultDemoEntries.call(ctx as never);
    ctx.dockTask.mockClear();
    await DockEngineService.prototype.ensureDefaultDemoEntries.call(ctx as never);
    expect(ctx.dockTask).not.toHaveBeenCalled();
  });

  it('does not use local fallback or certify a seed after account switches during await', async () => {
    const ctx = context();
    let owner = 'local-user';
    ctx.auth.currentUserId = () => owner;
    ctx.dockTask.mockImplementation(async () => { owner = 'cloud-owner'; return false; });
    await DockEngineService.prototype.ensureDefaultDemoEntries.call(ctx as never);
    expect(ctx.dockTask).toHaveBeenCalledTimes(1);
    expect(ctx.dockExpanded.set).not.toHaveBeenCalled();
  });

  it('does not certify a successful old-owner await after switching to an authenticated owner', async () => {
    const ctx = context(); let owner = 'local-user'; ctx.auth.currentUserId = () => owner;
    ctx.dockTask.mockImplementation(async () => { owner = 'cloud-owner'; return true; });
    await DockEngineService.prototype.ensureDefaultDemoEntries.call(ctx as never);
    expect(ctx.dockTask).toHaveBeenCalledTimes(1);
    expect(ctx.dockExpanded.set).not.toHaveBeenCalled();
    expect(hasSeededDemoFixture('dock.primary')).toBe(false);
    expect(hasSeededDemoFixture('dock.backup')).toBe(false);
    expect(ctx.persistDockSnapshotNow).not.toHaveBeenCalled();
  });

  it('does not publish fallback or seed receipts after a same-owner runtime reset', async () => {
    const ctx = context();
    ctx.dockTask.mockImplementation(async () => {
      DockEngineService.prototype.reset.call(ctx as never);
      return false;
    });
    await DockEngineService.prototype.ensureDefaultDemoEntries.call(ctx as never);
    expect(ctx.dockTask).toHaveBeenCalledTimes(1);
    expect(ctx.entries()).toEqual([]);
    expect(ctx.persistDockSnapshotNow).not.toHaveBeenCalled();
    expect(ctx.dockExpanded.set).not.toHaveBeenCalled();
    expect(hasSeededDemoFixture('dock.primary')).toBe(false);
    expect(hasSeededDemoFixture('dock.backup')).toBe(false);
  });

  it('keeps the current-owner demo fallback durable and marks only persisted fixtures', async () => {
    const ctx = context(); ctx.dockTask.mockResolvedValue(false);
    await DockEngineService.prototype.ensureDefaultDemoEntries.call(ctx as never);
    expect(ctx.entries().map(entry => entry.taskId)).toEqual([ctx.primaryId, ctx.backupId]);
    expect(ctx.persistDockSnapshotNow).toHaveBeenCalledTimes(2);
    expect(hasSeededDemoFixture('dock.primary')).toBe(true);
    expect(hasSeededDemoFixture('dock.backup')).toBe(true);
    expect(ctx.dockExpanded.set).toHaveBeenCalledWith(true);
  });

  it('does not release a new generation lock from an old generation finally', async () => {
    const ctx = context(); let finishOld!: (saved: boolean) => void; let finishNew!: (saved: boolean) => void;
    ctx.dockTask.mockImplementationOnce(() => new Promise(resolve => { finishOld = resolve; }))
      .mockImplementationOnce(() => new Promise(resolve => { finishNew = resolve; }));
    const old = DockEngineService.prototype.ensureDefaultDemoEntries.call(ctx as never);
    DockEngineService.prototype.reset.call(ctx as never);
    const current = DockEngineService.prototype.ensureDefaultDemoEntries.call(ctx as never);
    expect(ctx.demoEnsureInFlight).toBe(true);
    finishOld(false); await old;
    expect(ctx.demoEnsureInFlight).toBe(true);
    expect(ctx.persistDockSnapshotNow).not.toHaveBeenCalled();
    finishNew(true); await current;
    expect(ctx.demoEnsureInFlight).toBe(false);
    expect(ctx.dockExpanded.set).toHaveBeenCalledTimes(1);
  });

  it('refuses stale completion after its active-project owner ticket retires', async () => {
    const ctx = context();
    ctx.dockTask.mockImplementation(async () => { ctx.projectState.isActiveProjectOwnerCurrent = () => false; return true; });
    await DockEngineService.prototype.ensureDefaultDemoEntries.call(ctx as never);
    expect(ctx.dockTask).toHaveBeenCalledTimes(1);
    expect(ctx.dockExpanded.set).not.toHaveBeenCalled();
    expect(hasSeededDemoFixture('dock.primary')).toBe(false);
    expect(ctx.persistDockSnapshotNow).not.toHaveBeenCalled();
  });

  it('does not certify a demo write after its snapshot owner changes without an auth signal update', async () => {
    const ctx = context();
    ctx.dockTask.mockImplementation(async () => { ctx.currentSnapshotUserId = 'another-snapshot-owner'; return true; });
    await DockEngineService.prototype.ensureDefaultDemoEntries.call(ctx as never);
    expect(ctx.dockTask).toHaveBeenCalledTimes(1);
    expect(ctx.dockExpanded.set).not.toHaveBeenCalled();
    expect(hasSeededDemoFixture('dock.primary')).toBe(false);
  });

  it('never selects substitute tasks when an identified task was deleted', async () => {
    const ctx = context();
    const project = ctx.projectState.getProjectWithCurrentData();
    project.tasks = project.tasks.filter(task => task.id !== ctx.primaryId);
    ctx.projectState.getProjectWithCurrentData.mockReturnValue(project);
    await DockEngineService.prototype.ensureDefaultDemoEntries.call(ctx as never);
    expect(ctx.dockTask).not.toHaveBeenCalled();
  });
});
