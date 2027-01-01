import { TestBed } from '@angular/core/testing';
import { signal } from '@angular/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DockEngineService } from './dock-engine.service';
import { DockCloudSyncService } from './dock-cloud-sync.service';
import { DockSnapshotPersistenceService } from './dock-snapshot-persistence.service';
import { TaskStore, SimpleSyncService, FocusConsoleSyncService } from '../core-bridge';
import { ActionQueueService } from './action-queue.service';
import { QueueBackupService } from './queue-backup.service';
import { AuthService } from './auth.service';
import { FocusPreferenceService } from './focus-preference.service';
import { PreferenceService } from './preference.service';
import { ProjectStateService } from './project-state.service';
import { TaskOperationAdapterService } from './task-operation-adapter.service';
import { BlackBoxService } from './black-box.service';
import { LoggerService } from './logger.service';
import { ToastService } from './toast.service';
import { FocusAttentionService } from './focus-attention.service';
import { FocusHudWindowService } from './focus-hud-window.service';
import { Task } from '../models';
import { registerDockEngineAutoLaneSpecs } from './dock-engine-auto-lane.spec-helpers';
import { registerDockEngineBasicDockingSpecs } from './dock-engine-basic-docking.spec-helpers';
import { registerDockEngineCommandCenterSpecs } from './dock-engine-command-center.spec-helpers';
import { registerDockEngineConsoleCompletionSpecs } from './dock-engine-console-completion.spec-helpers';
import { registerDockEngineFocusSessionSpecs } from './dock-engine-focus-session.spec-helpers';
import { registerDockEngineRoutineLifecycleSpecs } from './dock-engine-routine-lifecycle.spec-helpers';
import { registerDockEngineSnapshotPreferenceSpecs } from './dock-engine-snapshot-preferences.spec-helpers';
import { registerDockEngineRestAndAttentionSpecs } from './dock-engine-rest-and-attention.spec-helpers';
import { DEFAULT_FOCUS_PREFERENCES } from '../models/focus';
import { resetDockEngineIdbKeyvalMocks } from './dock-engine-idb-keyval.spec-helpers';

vi.mock('idb-keyval', () => {
  const store = new Map<unknown, unknown>();
  const updateValue = async (key: unknown, updater: (value: unknown) => unknown) => {
    const next = updater(store.get(key));
    store.set(key, next);
  };
  return {
    clear: vi.fn().mockResolvedValue(undefined),
    createStore: vi.fn(() => ({})),
    del: vi.fn().mockResolvedValue(undefined),
    get: vi.fn().mockImplementation(async (key: unknown) => store.get(key) ?? null),
    keys: vi.fn().mockResolvedValue([]),
    set: vi.fn().mockResolvedValue(undefined),
    update: vi.fn().mockImplementation(updateValue),
    values: vi.fn().mockResolvedValue([]),
    __reset: () => store.clear(),
    __get: (key: unknown) => store.get(key) ?? null,
    __update: updateValue,
  };
});

describe('DockEngineService', () => {
  let service: DockEngineService;
  let currentUserId: ReturnType<typeof signal<string | null>>;
  let activeProjectId: ReturnType<typeof signal<string | null>>;
  let focusPreferences: ReturnType<typeof signal<typeof DEFAULT_FOCUS_PREFERENCES>>;

  type MockAddTaskResult =
    | { ok: true; value: string }
    | { ok: false; error: { message: string } };

  type MockBlackBoxCreateResult =
    | { ok: true; value: { id: string; content: string } }
    | { ok: false; error: { message: string } };

  const taskMap = new Map<string, Task>();
  const taskProjectMap = new Map<string, string>();
  const projectConnections = new Map<string, Array<{ id: string; source: string; target: string; deletedAt?: string | null }>>();

  const mockPreferenceService = {
    saveUserPreferences: vi.fn().mockResolvedValue(true),
  };

  const mockSyncService = {
    loadFocusSession: vi.fn().mockResolvedValue(null),
    listRoutineTasks: vi.fn().mockResolvedValue([]),
    importLegacyDockSnapshot: vi.fn().mockResolvedValue(null),
  };

  const mockActionQueue = {
    enqueue: vi.fn(() => crypto.randomUUID()),
    enqueueForOwner: vi.fn().mockResolvedValue('queued-owner-action'),
    enqueueDurablyForOwner: vi.fn().mockResolvedValue('queued-owner-action'),
    deadLetterQueue: () => [],
    getActionsForEntity: () => [],
  };

  const mockTaskOps = {
    updateTaskContent: vi.fn(),
    updateTaskExpectedMinutes: vi.fn().mockResolvedValue(true),
    updateTaskCognitiveLoad: vi.fn().mockResolvedValue(true),
    updateTaskWaitMinutes: vi.fn().mockResolvedValue(true),
    updateTaskPlannerFields: vi.fn().mockResolvedValue(true),
    updateTaskStatus: vi.fn().mockResolvedValue(true),
    addTask: vi.fn((title: string): MockAddTaskResult => ({ ok: true, value: `created-${title}-${crypto.randomUUID()}` })),
  };

  const mockBlackBoxService = {
    create: vi.fn((payload?: { content?: string; focusMeta?: { title?: string } }): MockBlackBoxCreateResult => ({
      ok: true,
      value: {
        id: `bb-${crypto.randomUUID()}`,
        content: payload?.content ?? payload?.focusMeta?.title ?? '',
      },
    })),
    createDurably: vi.fn((payload?: { content?: string; focusMeta?: { title?: string } }): Promise<MockBlackBoxCreateResult> => Promise.resolve({
      ok: true as const,
      value: {
        id: `bb-${crypto.randomUUID()}`,
        content: payload?.content ?? payload?.focusMeta?.title ?? '',
      },
    })),
    getEntry: vi.fn(() => undefined),
    archive: vi.fn(() => ({ ok: true as const, value: undefined })),
    archiveDurably: vi.fn(() => Promise.resolve({ ok: true as const, value: undefined })),
    markAsCompleted: vi.fn(() => ({ ok: true as const, value: undefined })),
    markAsCompletedDurably: vi.fn(() => Promise.resolve({ ok: true as const, value: undefined })),
  };

  const mockProjectState = {
    activeProjectId: () => activeProjectId(),
    projects: () =>
      Array.from(new Set(taskProjectMap.values())).map(projectId => ({
        id: projectId,
        name: projectId,
        description: '',
        createdDate: new Date().toISOString(),
        tasks: Array.from(taskMap.values()).filter(task => taskProjectMap.get(task.id) === projectId),
        connections: projectConnections.get(projectId) ?? [],
      })),
    updateProjects: vi.fn(),
    getProject: vi.fn((id: string) => ({
      id,
      name: id,
      description: '',
      createdDate: new Date().toISOString(),
      tasks: [],
      connections: projectConnections.get(id) ?? [],
    })),
  };

  // LoggerService：测试不关注日志输出，提供最小无操作实现
  const mockLogger = {
    info: vi.fn(),
    debug: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    category: () => ({ warn: () => {}, error: () => {}, info: () => {}, debug: () => {} }),
  };

  const mockToast = {
    info: vi.fn(),
    warning: vi.fn(),
    error: vi.fn(),
  };

  const mockFocusAttention = {
    updateBadge: vi.fn(),
    notify: vi.fn().mockResolvedValue(undefined),
  };

  const mockFocusHudWindow = {
    isActive: signal(false),
    isSupported: signal(true),
  };

  const mockTaskStore = {
    tasksMap: signal<Map<string, Task>>(new Map(), { equal: () => false }),
    getTask: vi.fn((id: string) => taskMap.get(id)),
    getTaskProjectId: vi.fn((id: string) => taskProjectMap.get(id) ?? null),
    getTasksByProject: vi.fn((projectId: string) =>
      Array.from(taskMap.values()).filter(task => taskProjectMap.get(task.id) === projectId),
    ),
    setTask: vi.fn((task: Task, projectId: string) => {
      taskMap.set(task.id, task);
      taskProjectMap.set(task.id, projectId);
      mockTaskStore.tasksMap.update(map => {
        map.set(task.id, task);
        return map;
      });
    }),
  };

  const mockFocusPreferenceService = {
    preferences: () => focusPreferences(),
    update: vi.fn((updates: Partial<typeof DEFAULT_FOCUS_PREFERENCES>) => {
      focusPreferences.update(current => ({ ...current, ...updates }));
    }),
  };

  const seedTask = (id: string, options?: Partial<Task> & { projectId?: string }): void => {
    const projectId = options?.projectId ?? 'project-1';
    const task: Task = {
      id,
      title: options?.title ?? id,
      content: options?.content ?? '',
      stage: options?.stage ?? null,
      parentId: options?.parentId ?? null,
      order: options?.order ?? 0,
      rank: options?.rank ?? 1,
      status: options?.status ?? 'active',
      x: options?.x ?? 0,
      y: options?.y ?? 0,
      createdDate: options?.createdDate ?? new Date().toISOString(),
      updatedAt: options?.updatedAt,
      displayId: options?.displayId ?? id,
      shortId: options?.shortId,
      hasIncompleteTask: options?.hasIncompleteTask,
      deletedAt: options?.deletedAt ?? null,
      attachments: options?.attachments,
      tags: options?.tags,
      priority: options?.priority,
      dueDate: options?.dueDate,
      expected_minutes: options?.expected_minutes ?? null,
      cognitive_load: options?.cognitive_load ?? null,
      wait_minutes: options?.wait_minutes ?? null,
      parkingMeta: options?.parkingMeta,
    };
    taskMap.set(id, task);
    taskProjectMap.set(id, projectId);
    mockTaskStore.tasksMap.update(map => {
      map.set(id, task);
      return map;
    });
  };

  const seedConnection = (projectId: string, source: string, target: string): void => {
    const list = projectConnections.get(projectId) ?? [];
    list.push({
      id: `${source}->${target}`,
      source,
      target,
      deletedAt: null,
    });
    projectConnections.set(projectId, list);
  };

  beforeEach(async () => {
    await resetDockEngineIdbKeyvalMocks();
    vi.useFakeTimers();
    localStorage.clear();
    taskMap.clear();
    taskProjectMap.clear();
    projectConnections.clear();
    currentUserId = signal('user-1');
    activeProjectId = signal('project-1');
    focusPreferences = signal({ ...DEFAULT_FOCUS_PREFERENCES });
    mockTaskStore.tasksMap.set(new Map());
    mockPreferenceService.saveUserPreferences.mockClear();
    mockSyncService.loadFocusSession.mockClear();
    mockSyncService.listRoutineTasks.mockClear();
    mockSyncService.importLegacyDockSnapshot.mockClear();
    mockActionQueue.enqueue.mockClear();
    mockActionQueue.enqueueForOwner.mockClear();
    mockActionQueue.enqueueDurablyForOwner.mockClear();
    mockTaskStore.getTasksByProject.mockClear();
    mockTaskOps.updateTaskContent.mockClear();
    mockTaskOps.updateTaskExpectedMinutes.mockClear();
    mockTaskOps.updateTaskExpectedMinutes.mockResolvedValue(true);
    mockTaskOps.updateTaskCognitiveLoad.mockClear();
    mockTaskOps.updateTaskCognitiveLoad.mockResolvedValue(true);
    mockTaskOps.updateTaskWaitMinutes.mockClear();
    mockTaskOps.updateTaskWaitMinutes.mockResolvedValue(true);
    mockTaskOps.updateTaskPlannerFields.mockClear();
    mockTaskOps.updateTaskPlannerFields.mockResolvedValue(true);
    mockTaskOps.updateTaskStatus.mockClear();
    mockTaskOps.updateTaskStatus.mockResolvedValue(true);
    mockTaskOps.addTask.mockClear();
    mockBlackBoxService.create.mockClear();
    mockBlackBoxService.createDurably.mockClear();
    mockBlackBoxService.getEntry.mockClear();
    mockBlackBoxService.getEntry.mockReturnValue(undefined);
    mockBlackBoxService.archive.mockClear();
    mockBlackBoxService.archiveDurably.mockClear();
    mockBlackBoxService.markAsCompleted.mockClear();
    mockBlackBoxService.markAsCompletedDurably.mockClear();
    mockProjectState.updateProjects.mockClear();
    mockProjectState.getProject.mockClear();
    mockToast.info.mockClear();
    mockToast.warning.mockClear();
    mockToast.error.mockClear();
    mockFocusAttention.updateBadge.mockClear();
    mockFocusAttention.notify.mockClear();
    mockFocusHudWindow.isActive.set(false);
    mockFocusPreferenceService.update.mockClear();
    mockLogger.info.mockClear();
    mockLogger.debug.mockClear();
    mockLogger.warn.mockClear();
    mockLogger.error.mockClear();

    service = createEngine();
  });

  function createEngine(): DockEngineService {
    TestBed.configureTestingModule({
      providers: [
        DockEngineService,
        { provide: TaskStore, useValue: mockTaskStore },
        { provide: PreferenceService, useValue: mockPreferenceService },
        { provide: SimpleSyncService, useValue: mockSyncService },
        { provide: ActionQueueService, useValue: mockActionQueue },
        { provide: ProjectStateService, useValue: mockProjectState },
        { provide: TaskOperationAdapterService, useValue: mockTaskOps },
        { provide: BlackBoxService, useValue: mockBlackBoxService },
        { provide: AuthService, useValue: { currentUserId } },
        { provide: FocusPreferenceService, useValue: mockFocusPreferenceService },
        { provide: LoggerService, useValue: mockLogger },
        { provide: ToastService, useValue: mockToast },
        { provide: FocusAttentionService, useValue: mockFocusAttention },
        { provide: FocusHudWindowService, useValue: mockFocusHudWindow },
      ],
    });

    return TestBed.inject(DockEngineService);
  }

  afterEach(() => {
    TestBed.resetTestingModule();
    vi.runOnlyPendingTimers();
    vi.useRealTimers();
  });

  it('uses restored Dock state as the persistence baseline before the next effect flush', async () => {
    TestBed.flushEffects();
    await vi.advanceTimersByTimeAsync(5000);
    TestBed.flushEffects();
    const schedulePush = vi.spyOn(TestBed.inject(DockCloudSyncService), 'scheduleCloudPush');
    const snapshot = service.exportSnapshot();
    const restored = { ...snapshot, savedAt: new Date(Date.now() + 1000).toISOString(), muteWaitTone: !snapshot.muteWaitTone };

    service.restoreSnapshot(restored);
    TestBed.flushEffects();

    expect(service.exportSnapshot().muteWaitTone).toBe(restored.muteWaitTone);
    expect(service.exportSnapshot().savedAt).toBe(restored.savedAt);
    expect(schedulePush).not.toHaveBeenCalled();

    service.muteWaitTone.set(snapshot.muteWaitTone);
    TestBed.flushEffects();

    expect(schedulePush).toHaveBeenCalledOnce();
    expect(schedulePush).toHaveBeenCalledWith('user-1', expect.objectContaining({ muteWaitTone: snapshot.muteWaitTone }));
  });

  it('keeps an idle cross-day restore with no slots quiet through ticks, then sends a real edit', async () => {
    TestBed.flushEffects();
    await vi.advanceTimersByTimeAsync(5000);
    TestBed.flushEffects();
    const push = vi.spyOn(TestBed.inject(DockCloudSyncService), 'scheduleCloudPush');
    const old = service.exportSnapshot();
    const snapshot = {
      ...old,
      dailySlots: [],
      dailyResetDate: '2020-01-01',
      session: { ...old.session, focusSessionId: crypto.randomUUID(), focusSessionStartedAt: Date.now() - 60000,
        focusSessionBaseUpdatedAt: '2020-01-01T04:37:48.697872+00:00' },
      savedAt: '2020-01-01T05:00:00.000Z',
    };
    mockActionQueue.enqueueDurablyForOwner.mockClear();
    service.restoreSnapshot(snapshot);
    TestBed.flushEffects();
    await vi.advanceTimersByTimeAsync(23000);
    TestBed.flushEffects();
    expect(push).not.toHaveBeenCalled();
    expect(mockActionQueue.enqueueDurablyForOwner).not.toHaveBeenCalled();
    expect(service.exportSnapshot().savedAt).toBe(snapshot.savedAt);
    service.muteWaitTone.set(!snapshot.muteWaitTone);
    TestBed.flushEffects();
    await vi.advanceTimersByTimeAsync(3500);
    expect(push).toHaveBeenCalledOnce();
    expect(mockActionQueue.enqueueDurablyForOwner).toHaveBeenCalledExactlyOnceWith('user-1', expect.objectContaining({
      entityType: 'focus-session', entityId: snapshot.session.focusSessionId,
      payload: expect.objectContaining({ record: expect.objectContaining({
        baseUpdatedAt: snapshot.session.focusSessionBaseUpdatedAt,
        snapshot: expect.objectContaining({ muteWaitTone: !snapshot.muteWaitTone }),
      }) }),
    }));
  });

  it('persists a panel-only collapse locally without pushing a stale terminal Focus session', async () => {
    TestBed.flushEffects();
    await vi.advanceTimersByTimeAsync(5000);
    TestBed.flushEffects();
    const old = service.exportSnapshot();
    const snapshot = {
      ...old, focusMode: false, isDockExpanded: true, dailySlots: [],
      session: { ...old.session, focusSessionId: crypto.randomUUID(), focusSessionStartedAt: Date.now() - 60000,
        focusSessionEndedAt: Date.now() - 30000, focusSessionBaseUpdatedAt: '2020-01-01T04:37:48.697872+00:00' },
      savedAt: '2020-01-01T05:00:00.000Z',
    };
    service.restoreSnapshot(snapshot);
    TestBed.flushEffects();
    const push = vi.spyOn(TestBed.inject(DockCloudSyncService), 'scheduleCloudPush');
    mockActionQueue.enqueueDurablyForOwner.mockClear();
    expect(service.dockExpanded()).toBe(true);
    await expect(service.setDockExpanded(false)).resolves.toBe(true);
    TestBed.flushEffects();
    await vi.advanceTimersByTimeAsync(4000);
    TestBed.flushEffects();
    expect(service.dockExpanded()).toBe(false);
    expect(push).not.toHaveBeenCalled();
    expect(mockActionQueue.enqueueDurablyForOwner).not.toHaveBeenCalled();
    const shadow = JSON.parse(localStorage.getItem('nanoflow.dock-snapshot.v3.user-1') ?? '{}');
    expect(shadow.isDockExpanded).toBe(false);
    expect(shadow.localPendingTerminalPush).toBeUndefined();
    service.muteWaitTone.set(!old.muteWaitTone);
    TestBed.flushEffects();
    expect(push).toHaveBeenCalledOnce();
  });

  it('does not cancel a real pending close edit when the panel is folded before the debounce', async () => {
    seedTask('A');
    await service.dockTask('A', 'combo-select', { zoneSource: 'manual' });
    await expect(service.toggleFocusMode()).resolves.toBe(true);
    await expect(service.toggleFocusMode()).resolves.toBe(true);
    TestBed.flushEffects();
    const closed = service.exportSnapshot().session.focusSessionId;
    const nextMute = !service.muteWaitTone();
    await expect(service.toggleMuteWaitTone()).resolves.toBe(true);
    TestBed.flushEffects();
    const before = service.exportSnapshot();
    await expect(service.setDockExpanded(!before.isDockExpanded)).resolves.toBe(true);
    TestBed.flushEffects();
    const { get } = await import('idb-keyval');
    const key = TestBed.inject(DockSnapshotPersistenceService).localCacheKey('user-1');
    const expected = { savedAt: before.savedAt, muteWaitTone: nextMute, isDockExpanded: !before.isDockExpanded,
      localPendingTerminalPush: { sessionId: closed, savedAt: before.savedAt } };
    expect(await get(key)).toMatchObject(expected);
    expect(JSON.parse(localStorage.getItem('nanoflow.dock-snapshot.v3.user-1')!)).toMatchObject(expected);
    await vi.advanceTimersByTimeAsync(6000);
    TestBed.flushEffects();
    expect(await get(key)).toMatchObject({ savedAt: before.savedAt, muteWaitTone: nextMute,
      isDockExpanded: !before.isDockExpanded });
    expect(JSON.parse(localStorage.getItem('nanoflow.dock-snapshot.v3.user-1')!)).toMatchObject({
      savedAt: before.savedAt, muteWaitTone: nextMute, isDockExpanded: !before.isDockExpanded,
    });
  });

  it('patches only visibility in a newer tab snapshot and keeps its operation receipt and journal', async () => {
    TestBed.flushEffects();
    await vi.advanceTimersByTimeAsync(5000);
    TestBed.flushEffects();
    const { get, update } = await import('idb-keyval');
    const key = TestBed.inject(DockSnapshotPersistenceService).localCacheKey('user-1');
    const shadowKey = 'nanoflow.dock-snapshot.v3.user-1';
    const previous = service.exportSnapshot();
    const next = { ...previous, isDockExpanded: true, muteWaitTone: !previous.muteWaitTone,
      savedAt: '2030-01-01T00:00:00.000Z',
      session: { ...previous.session, focusSessionId: crypto.randomUUID() } };
    const durable = { ...next,
      localQueueReceipt: { ownerUserId: 'user-1', sessionId: next.session.focusSessionId, operationId: crypto.randomUUID() },
      localFocusCloseJournal: [{ kind: 'retain-unknown-evidence' }] };
    await update(key, () => durable);
    localStorage.setItem(shadowKey, JSON.stringify(next));
    const push = vi.spyOn(TestBed.inject(DockCloudSyncService), 'scheduleCloudPush');
    await expect(service.setDockExpanded(false)).resolves.toBe(true);
    TestBed.flushEffects();
    expect(await get(key)).toStrictEqual({ ...durable, isDockExpanded: false });
    expect(JSON.parse(localStorage.getItem(shadowKey)!)).toEqual(JSON.parse(JSON.stringify({ ...next, isDockExpanded: false })));
    expect(service.exportSnapshot().savedAt).toBe(previous.savedAt);
    await service.setDockExpanded(true, { persistPreference: false });
    TestBed.flushEffects();
    expect(service.dockExpanded()).toBe(true);
    expect(service.exportSnapshot().isDockExpanded).toBe(false);
    expect(await get(key)).toStrictEqual({ ...durable, isDockExpanded: false });
    expect(push).not.toHaveBeenCalled();
  });

  it('starts an empty local Dock without creating a new cloud session', async () => {
    const push = vi.spyOn(TestBed.inject(DockCloudSyncService), 'scheduleCloudPush');
    TestBed.flushEffects();
    await vi.advanceTimersByTimeAsync(12000);
    TestBed.flushEffects();
    expect(service.exportSnapshot().entries).toEqual([]);
    expect(push).not.toHaveBeenCalled();
    expect(mockActionQueue.enqueueDurablyForOwner).not.toHaveBeenCalled();
  });

  it('does not push a stale Focus revision when hydrating the first remote routine after midnight', async () => {
    TestBed.flushEffects();
    await vi.advanceTimersByTimeAsync(5000);
    TestBed.flushEffects();
    const savedAt = '2020-01-01T05:00:00.000Z';
    service.restoreSnapshot({ ...service.exportSnapshot(), dailySlots: [], dailyResetDate: '2020-01-01', savedAt });
    TestBed.flushEffects();
    const cloud = TestBed.inject(FocusConsoleSyncService);
    vi.spyOn(cloud, 'loadFocusSession').mockResolvedValue({ ok: true, value: null });
    const id = crypto.randomUUID();
    vi.spyOn(cloud, 'listRoutineTasks').mockResolvedValue({ ok: true, value: [{
      routineId: id, title: 'Remote', triggerCondition: 'any-blank-period', maxTimesPerDay: 2, isEnabled: true,
    }] });
    const push = vi.spyOn(TestBed.inject(DockCloudSyncService), 'scheduleCloudPush');
    service.refreshFocusSessionFromCloud('user-1');
    await vi.advanceTimersByTimeAsync(1000);
    TestBed.flushEffects();
    await vi.advanceTimersByTimeAsync(11000);
    TestBed.flushEffects();
    expect(service.exportSnapshot().dailySlots).toMatchObject([{ id, todayCompletedCount: 0 }]);
    expect(service.exportSnapshot().dailyResetDate).not.toBe('2020-01-01');
    expect(push).not.toHaveBeenCalled();
    expect(service.exportSnapshot().savedAt).toBe(savedAt);
  });

  it.each([false, true])('hydrates remote routines with pending local edit=%s', async (localEdit) => {
    TestBed.flushEffects();
    await vi.advanceTimersByTimeAsync(5000);
    TestBed.flushEffects();
    const cloud = TestBed.inject(FocusConsoleSyncService);
    vi.spyOn(cloud, 'loadFocusSession').mockResolvedValue({ ok: true, value: null });
    const id = crypto.randomUUID();
    const muted = !service.muteWaitTone();
    vi.spyOn(cloud, 'listRoutineTasks').mockImplementation(async () => {
      if (localEdit) service.muteWaitTone.set(muted);
      return { ok: true, value: [{
        routineId: id, title: 'Cloud routine', triggerCondition: 'any-blank-period', maxTimesPerDay: 2, isEnabled: true,
      }] };
    });
    const persist = vi.spyOn(TestBed.inject(DockSnapshotPersistenceService), 'scheduleLocalPersist');
    const push = vi.spyOn(TestBed.inject(DockCloudSyncService), 'scheduleCloudPush');
    const savedAt = service.exportSnapshot().savedAt;

    service.refreshFocusSessionFromCloud('user-1');
    await vi.advanceTimersByTimeAsync(1000);
    TestBed.flushEffects();

    expect(service.exportSnapshot().dailySlots).toEqual(expect.arrayContaining([expect.objectContaining({ id })]));
    expect(persist).toHaveBeenCalledWith(expect.any(Function), 'user-1', expect.any(Function));
    if (localEdit) {
      expect(push).toHaveBeenCalledOnce();
      expect(push).toHaveBeenCalledWith('user-1', expect.objectContaining({ muteWaitTone: muted }));
    } else {
      expect(push).not.toHaveBeenCalled();
      expect(service.exportSnapshot().savedAt).toBe(savedAt);
    }
  });

  registerDockEngineBasicDockingSpecs({
    service: () => service,
    seedTask,
    taskMap,
    taskProjectMap,
    mockActionQueue,
    mockBlackBoxService,
    mockFocusAttention,
    mockFocusHudWindow,
    mockFocusPreferenceService,
    mockTaskOps,
    mockTaskStore,
    mockToast,
    testBed: TestBed,
  });

  registerDockEngineAutoLaneSpecs({
    service: () => service,
    seedTask,
    seedConnection,
    taskMap,
    taskProjectMap,
    mockActionQueue,
    mockBlackBoxService,
    mockFocusAttention,
    mockFocusHudWindow,
    mockFocusPreferenceService,
    mockTaskOps,
    mockTaskStore,
    mockToast,
    testBed: TestBed,
  });

  it('refreshes a docked project task after Text and Flow edits without writing the snapshot', async () => {
    seedTask('linked', { title: '原名', content: '原稿', expected_minutes: 25, wait_minutes: 10, cognitive_load: 'high' });
    await service.dockTask('linked');
    const stored = service.entries();
    const before = structuredClone(service.exportSnapshot().entries);
    const writes = mockTaskOps.updateTaskPlannerFields.mock.calls.length;
    expect(service.orderedDockEntries()[0].title).toBe('原名');
    seedTask('linked', { title: '已修改', content: '最后一行', expected_minutes: 50, wait_minutes: 15, cognitive_load: 'low' });
    const updated = { title: '已修改', detail: '最后一行', expectedMinutes: 50, waitMinutes: 15, load: 'low' };
    expect(service.orderedDockEntries()[0]).toMatchObject(updated);
    expect(service.consoleVisibleEntries()[0]).toMatchObject(updated);
    expect(service.entries()).toBe(stored);
    expect(service.exportSnapshot().entries).toEqual(before);
    expect(mockTaskOps.updateTaskPlannerFields).toHaveBeenCalledTimes(writes);
    // Changing just the wait should not put an old estimate back on the task.
    await service.setWaitTime('linked', 20);
    expect(mockTaskOps.updateTaskPlannerFields).toHaveBeenLastCalledWith('linked', { expectedMinutes: 50, waitMinutes: 20 });
    await service.toggleLoad('linked', 'up');
    expect(mockTaskOps.updateTaskPlannerFields).toHaveBeenLastCalledWith('linked', { cognitiveLoad: 'high' });
  });

  it('keeps the dock timer, ignores stale owners and leaves inline entries independent', async () => {
    seedTask('scoped', { title: '原名', expected_minutes: 25, wait_minutes: 10 });
    await service.dockTask('scoped');
    const original = service.entries()[0];
    const running = { ...original, status: 'suspended_waiting' as const, waitStartedAt: new Date().toISOString() };
    service.entries.set([running]);
    seedTask('scoped', { title: '新题目', expected_minutes: 35, wait_minutes: 30 });
    expect(service.orderedDockEntries()[0]).toMatchObject({title: '新题目', waitMinutes: 10, waitStartedAt: running.waitStartedAt});
    await service.setExpectedTime('scoped', 55);
    expect(mockTaskOps.updateTaskPlannerFields).toHaveBeenLastCalledWith('scoped', { expectedMinutes: 55, waitMinutes: 30 });
    expect(service.entries()[0]).toMatchObject({waitMinutes: 10, waitStartedAt: running.waitStartedAt});
    service.entries.set([{ ...original, sourceKind: 'dock-created' }]);
    expect(service.orderedDockEntries()[0].title).toBe('原名');
    service.entries.set([original]);
    seedTask('scoped', { projectId: 'other', title: '不应混入' });
    expect(service.orderedDockEntries()[0].title).toBe('原名');
    const writes = mockTaskOps.updateTaskPlannerFields.mock.calls.length;
    await expect(service.setExpectedTime('scoped', 120)).resolves.toBe(false);
    expect(mockTaskOps.updateTaskPlannerFields).toHaveBeenCalledTimes(writes);
    seedTask('scoped', { title: '已删除', deletedAt: new Date().toISOString() });
    expect(service.orderedDockEntries()[0].title).toBe('原名');
    seedTask('scoped', { title: '原名', content: '', expected_minutes: null, wait_minutes: null });
    expect(service.orderedDockEntries()[0]).toMatchObject({ expectedMinutes: null, waitMinutes: null });
    mockTaskStore.tasksMap.set(new Map());
    expect(service.orderedDockEntries()[0]).toMatchObject({ expectedMinutes: 25, waitMinutes: 10 });
    await expect(service.setWaitTime('scoped', 5)).resolves.toBe(false);
    expect(mockTaskOps.updateTaskPlannerFields).toHaveBeenCalledTimes(writes);
  });

  it('does not apply a previous project save after the source task moved to another project', async () => {
    seedTask('moved', { expected_minutes: 42 });
    await service.dockTask('moved');
    const stored = service.entries();
    mockTaskOps.updateTaskPlannerFields.mockImplementationOnce(async () => {
      seedTask('moved', { projectId: 'other', expected_minutes: 120 });
      return true;
    });
    await expect(service.setWaitTime('moved', 12)).resolves.toBe(false);
    expect(service.entries()).toBe(stored);
    expect(service.orderedDockEntries()[0].waitMinutes).toBeNull();
    expect(taskMap.get('moved')?.expected_minutes).toBe(120);
  });

  it('dockTask should inherit expected/load/wait attributes from task entity', async () => {
    seedTask('inherit-task', {
      expected_minutes: 35,
      cognitive_load: 'high',
      wait_minutes: 8,
    });

    await service.dockTask('inherit-task');

    const entry = service.entries().find(item => item.taskId === 'inherit-task');
    expect(entry?.expectedMinutes).toBe(35);
    expect(entry?.load).toBe('high');
    expect(entry?.waitMinutes).toBe(8);
  });

  it('dockTask should auto-raise expected minutes when inherited wait exceeds expected', async () => {
    seedTask('inherit-invalid-task', {
      expected_minutes: 10,
      cognitive_load: 'low',
      wait_minutes: 25,
    });

    await service.dockTask('inherit-invalid-task');

    const entry = service.entries().find(item => item.taskId === 'inherit-invalid-task');
    expect(entry?.expectedMinutes).toBe(25);
    expect(entry?.waitMinutes).toBe(25);
    expect(mockTaskOps.updateTaskPlannerFields).toHaveBeenCalledWith('inherit-invalid-task', {
      cognitiveLoad: 'low',
      expectedMinutes: 25,
      waitMinutes: 25,
    });
  });

  it('dock edits should write planner attributes back to active task', async () => {
    seedTask('sync-task');
    await service.dockTask('sync-task');

    // Publish the actual patch, including explicit clears, before the next gesture reads it.
    const publish = async (id: string, patch: Partial<{ expectedMinutes: number | null; waitMinutes: number | null; cognitiveLoad: 'low' | 'high' | null }>) => {
      const task = taskMap.get(id)!;
      mockTaskStore.setTask({
        ...task,
        ...('expectedMinutes' in patch ? { expected_minutes: patch.expectedMinutes } : {}),
        ...('waitMinutes' in patch ? { wait_minutes: patch.waitMinutes } : {}),
        ...('cognitiveLoad' in patch ? { cognitive_load: patch.cognitiveLoad } : {}),
      }, 'project-1');
      return true;
    };
    mockTaskOps.updateTaskPlannerFields.mockImplementationOnce(publish).mockImplementationOnce(publish).mockImplementationOnce(publish);
    await service.toggleLoad('sync-task', 'up');
    await service.setExpectedTime('sync-task', 42);
    await service.setWaitTime('sync-task', 15);
    expect(service.orderedDockEntries()[0]).toMatchObject({expectedMinutes: 42, waitMinutes: 15, load: 'high'});

    expect(mockTaskOps.updateTaskPlannerFields).toHaveBeenCalledWith('sync-task', { cognitiveLoad: 'high' });
    expect(mockTaskOps.updateTaskPlannerFields).toHaveBeenCalledWith('sync-task', {
      expectedMinutes: 42,
      waitMinutes: null,
    });
    expect(mockTaskOps.updateTaskPlannerFields).toHaveBeenCalledWith('sync-task', {
      expectedMinutes: 42,
      waitMinutes: 15,
    });
  });

  it('createInDock should create shared black-box entry and record sourceBlackBoxEntryId', async () => {
    mockBlackBoxService.createDurably.mockResolvedValueOnce({
      ok: true,
      value: { id: 'bb-inline-1', content: 'Inline Task' },
    });

    const dockEntryId = await service.createInDock('Inline Task', 'backup', 'low', {
      expectedMinutes: 25,
      waitMinutes: 5,
      detail: 'inline detail',
    });

    const entry = service.entries().find(item => item.taskId === dockEntryId);
    expect(entry).toBeDefined();
    expect(entry?.sourceKind).toBe('dock-created');
    expect(entry?.sourceBlackBoxEntryId).toBe('bb-inline-1');
    expect(entry?.inlineArchiveStatus).toBe('pending');
    expect(mockBlackBoxService.createDurably).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: null,
        focusMeta: expect.objectContaining({
          source: 'focus-console-inline',
          dockEntryId,
          lane: 'backup',
          title: 'Inline Task',
        }),
      }),
    );
    expect(mockBlackBoxService.create).not.toHaveBeenCalled();
  });

  it('createInDock should not create dock entry when durable black-box create fails', async () => {
    mockBlackBoxService.createDurably.mockResolvedValueOnce({
      ok: false,
      error: { message: 'network failed' },
    });

    const dockEntryId = await service.createInDock('Inline Fallback', 'combo-select', 'high');
    const entry = service.entries().find(item => item.taskId === dockEntryId);

    expect(dockEntryId).toBeNull();
    expect(entry).toBeUndefined();
  });

  it('archiveInlineEntriesToActiveProject should convert inline entries and replace with project-task', async () => {
    mockBlackBoxService.createDurably.mockResolvedValueOnce({
      ok: true,
      value: { id: 'bb-inline-archive-1', content: 'Archive Me' },
    });
    mockTaskOps.addTask.mockReturnValueOnce({
      ok: true as const,
      value: 'archived-task-1',
    });

    const inlineId = await service.createInDock('Archive Me', 'combo-select', 'high', {
      expectedMinutes: 40,
      waitMinutes: 10,
      detail: 'archive detail',
    });

    const result = await service.archiveInlineEntriesToActiveProject();
    const archivedEntry = service.entries().find(item => item.taskId === 'archived-task-1');

    expect(result).toEqual({ converted: 1, failed: 0 });
    expect(archivedEntry).toBeDefined();
    expect(archivedEntry?.sourceKind).toBe('project-task');
    expect(archivedEntry?.sourceProjectId).toBe('project-1');
    expect(archivedEntry?.inlineArchiveStatus).toBe('archived');
    expect(archivedEntry?.inlineArchivedTaskId).toBe('archived-task-1');
    expect(mockTaskOps.addTask).toHaveBeenCalledWith('Archive Me', 'archive detail', null, null, false);
    expect(mockTaskOps.updateTaskExpectedMinutes).toHaveBeenCalledWith('archived-task-1', 40);
    expect(mockTaskOps.updateTaskCognitiveLoad).toHaveBeenCalledWith('archived-task-1', 'high');
    expect(mockTaskOps.updateTaskWaitMinutes).toHaveBeenCalledWith('archived-task-1', 10);
    expect(mockBlackBoxService.archiveDurably).toHaveBeenCalledWith('bb-inline-archive-1');
    expect(mockBlackBoxService.archive).not.toHaveBeenCalled();
    expect(service.entries().some(item => item.taskId === inlineId)).toBe(false);
  });

  it('archiveInlineEntriesToActiveProject should mark failed when no active project', async () => {
    activeProjectId.set(null);
    mockBlackBoxService.createDurably.mockResolvedValueOnce({
      ok: true,
      value: { id: 'bb-no-project', content: 'No Project' },
    });

    const inlineId = await service.createInDock('No Project', 'backup', 'low');
    const result = await service.archiveInlineEntriesToActiveProject();
    const entry = service.entries().find(item => item.taskId === inlineId);

    expect(result).toEqual({ converted: 0, failed: 1 });
    expect(entry?.sourceKind).toBe('dock-created');
    expect(entry?.inlineArchiveStatus).toBe('failed');
    expect(mockTaskOps.addTask).not.toHaveBeenCalled();
  });

  it('archiveInlineEntriesToActiveProject should support partial failures', async () => {
    mockBlackBoxService.createDurably
      .mockResolvedValueOnce({ ok: true, value: { id: 'bb-partial-1', content: 'Partial A' } })
      .mockResolvedValueOnce({ ok: true, value: { id: 'bb-partial-2', content: 'Partial B' } });
    mockTaskOps.addTask
      .mockReturnValueOnce({ ok: true, value: 'partial-ok-task' })
      .mockReturnValueOnce({ ok: false, error: { message: 'addTask failed' } });

    const inlineA = await service.createInDock('Partial A', 'combo-select', 'low');
    const inlineB = await service.createInDock('Partial B', 'backup', 'high');

    const result = await service.archiveInlineEntriesToActiveProject();
    const entryA = service.entries().find(item => item.taskId === 'partial-ok-task');
    const entryB = service.entries().find(item => item.taskId === inlineB);

    expect(result).toEqual({ converted: 1, failed: 1 });
    expect(entryA?.sourceKind).toBe('project-task');
    expect(entryA?.inlineArchiveStatus).toBe('archived');
    expect(entryB?.sourceKind).toBe('dock-created');
    expect(entryB?.inlineArchiveStatus).toBe('failed');
    expect(service.entries().some(item => item.taskId === inlineA)).toBe(false);
  });

  it('cross-project planner sync should use durable outbox before TaskStore + ProjectState update path', async () => {
    seedTask('cross-task', {
      projectId: 'project-2',
      expected_minutes: 20,
      cognitive_load: 'low',
      wait_minutes: 5,
    });
    mockTaskStore.setTask.mockClear();
    mockProjectState.updateProjects.mockClear();

    await service.dockTask('cross-task');
    await service.setExpectedTime('cross-task', 55);

    expect(mockActionQueue.enqueueDurablyForOwner).toHaveBeenCalledWith(
      'user-1',
      expect.objectContaining({
        type: 'update',
        entityType: 'task',
        entityId: 'cross-task',
      }),
    );
    expect(mockTaskStore.setTask).toHaveBeenCalled();
    expect(mockProjectState.updateProjects).toHaveBeenCalled();
    expect(mockTaskOps.updateTaskExpectedMinutes).not.toHaveBeenCalledWith('cross-task', 55);
  });

  it('first suspend should hand the next console card the focus without duplicating the waiting task', async () => {
    seedTask('A');
    seedTask('B');
    seedTask('C');

    await service.dockTask('A', 'combo-select', { expectedMinutes: 60, load: 'high', zoneSource: 'manual' });
    await service.dockTask('B', 'combo-select', { expectedMinutes: 20, waitMinutes: 5, load: 'low', zoneSource: 'manual' });
    await service.dockTask('C', 'backup', { expectedMinutes: 40, load: 'high', zoneSource: 'manual' });
    service.toggleFocusMode();
    service.switchToTask('A');
    service.suspendTask('A', 20);

    expect(service.focusingEntry()?.taskId).toBe('B');
    expect(service.pendingDecision()).toBeNull();
    expect(service.entries().find(entry => entry.taskId === 'A')?.status).toBe('suspended_waiting');
    expect(service.consoleVisibleEntries().some(entry => entry.taskId === 'A')).toBe(false);
  });

  it('rejects a scrim action bound to a replaced Focus session before persistence', async () => {
    const persistence = TestBed.inject(DockSnapshotPersistenceService);
    const persist = vi.spyOn(persistence, 'persistImmediateSnapshot');
    const before = service.focusScrimOn();
    await expect(service.setFocusScrim(!before, 'retired-session')).resolves.toBe(false);
    expect(persist).not.toHaveBeenCalled();
    expect(service.focusScrimOn()).toBe(before);
  });

  it('does not publish a stale scrim persistence completion into a replacement Focus session', async () => {
    const persistence = TestBed.inject(DockSnapshotPersistenceService);
    let currentSession = 'first-session';
    vi.spyOn(service, 'focusSessionId').mockImplementation(() => currentSession);
    let complete!: (persisted: boolean) => void;
    vi.spyOn(persistence, 'persistImmediateSnapshot').mockImplementation(() => new Promise<boolean>(resolve => { complete = resolve; }));
    const before = service.focusScrimOn();
    const pending = service.setFocusScrim(!before, currentSession);
    currentSession = 'replacement-session';
    complete(true);
    await expect(pending).resolves.toBe(false);
    expect(service.focusScrimOn()).toBe(before);
  });

  it('toggleFocusMode should not expose entered focus state when snapshot persistence fails', async () => {
    const idbKeyval = await import('idb-keyval');
    seedTask('A');
    await service.dockTask('A', 'backup', { zoneSource: 'manual' });
    const initialScrimOn = service.focusScrimOn();
    vi.mocked(idbKeyval.update)
      .mockRejectedValueOnce(new Error('idb unavailable'))
      .mockRejectedValueOnce(new Error('idb unavailable'));

    await expect(service.toggleFocusMode()).resolves.toBe(false);

    expect(service.focusMode()).toBe(false);
    expect(service.focusScrimOn()).toBe(initialScrimOn);
    expect(service.exportSnapshot().focusSessionState).toBeNull();
    expect(service.exportSnapshot().focusMode).toBe(false);
  });

  it('exports unchanged Focus slots identically across clock ticks', async () => {
    seedTask('A');
    await service.dockTask('A', 'combo-select', { zoneSource: 'manual' });
    await expect(service.toggleFocusMode()).resolves.toBe(true);
    const first = service.exportSnapshot();
    expect(first.focusSessionState?.commandCenterTasks).toHaveLength(1);
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 60_000);
    try {
      expect(service.exportSnapshot().focusSessionState).toEqual(first.focusSessionState);
    } finally {
      clock.mockRestore();
    }
  });

  it('exiting Focus demotes the active task to a resumable main task', async () => {
    seedTask('A');
    await service.dockTask('A', 'combo-select', { zoneSource: 'manual' });

    await expect(service.toggleFocusMode()).resolves.toBe(true);
    expect(service.focusMode()).toBe(true);
    expect(service.focusingEntry()?.taskId).toBe('A');

    const originalSession = service.exportSnapshot().session;
    expect(originalSession.focusSessionBaseUpdatedAt).toBeNull();
    await expect(service.toggleFocusMode()).resolves.toBe(true);

    const entry = service.entries().find(item => item.taskId === 'A');
    const snapshot = service.exportSnapshot();
    expect(service.focusMode()).toBe(false);
    expect(service.focusingEntry()).toBeNull();
    expect(entry).toMatchObject({ status: 'pending_start', isMain: true });
    expect(snapshot.focusMode).toBe(false);
    expect(snapshot.focusSessionState).toBeNull();
    expect(snapshot.entries.find(item => item.taskId === 'A')).toMatchObject({
      status: 'pending_start',
      isMain: true,
    });
    expect(snapshot.session.focusSessionId).toBe(originalSession.focusSessionId);
    expect(snapshot.session.focusSessionStartedAt).toBe(originalSession.focusSessionStartedAt);
    expect(snapshot.session.mainTaskId).toBe('A');
  });

  it('queues the original Focus close when another session starts immediately', async () => {
    seedTask('A');
    await service.dockTask('A', 'combo-select', { zoneSource: 'manual' });
    await expect(service.toggleFocusMode()).resolves.toBe(true);
    const original = service.exportSnapshot().session;
    mockActionQueue.enqueueDurablyForOwner.mockClear();
    mockActionQueue.enqueueDurablyForOwner.mockRejectedValueOnce(new Error('queue temporarily unavailable'));

    const closing = service.toggleFocusMode();
    const endedAt = service.exportSnapshot().session.focusSessionEndedAt;
    const reopening = service.toggleFocusMode();
    await expect(closing).resolves.toBe(true);
    await expect(reopening).resolves.toBe(true);

    expect(endedAt).toBeGreaterThanOrEqual(original.focusSessionStartedAt!);
    const closeAction = expect.objectContaining({
      entityType: 'focus-session',
      entityId: original.focusSessionId,
      payload: expect.objectContaining({
        record: expect.objectContaining({
          startedAt: new Date(original.focusSessionStartedAt!).toISOString(),
          endedAt: new Date(endedAt!).toISOString(),
        }),
      }),
    });
    expect(mockActionQueue.enqueueDurablyForOwner).toHaveBeenNthCalledWith(1, 'user-1', closeAction);
    expect(mockActionQueue.enqueueDurablyForOwner).toHaveBeenNthCalledWith(2, 'user-1', closeAction);
    expect(service.focusMode()).toBe(true);
    expect(service.focusSessionId()).not.toBe(original.focusSessionId);
  });

  it('keeps the terminal close journal when both ActionQueue attempts fail', async () => {
    seedTask('A');
    await service.dockTask('A', 'combo-select', { zoneSource: 'manual' });
    await expect(service.toggleFocusMode()).resolves.toBe(true);
    const sessionId = service.focusSessionId();
    mockActionQueue.enqueueDurablyForOwner.mockClear();
    mockActionQueue.enqueueDurablyForOwner
      .mockRejectedValueOnce(new Error('queue unavailable'))
      .mockRejectedValueOnce(new Error('queue unavailable'));

    await expect(service.toggleFocusMode()).resolves.toBe(true);

    expect(service.focusMode()).toBe(false);
    expect(mockActionQueue.enqueueDurablyForOwner).toHaveBeenCalledTimes(2);
    const calls = (mockActionQueue.enqueueDurablyForOwner as unknown as {
      mock: { calls: Array<[string, { operationId: string; payload: { record: { id: string } } }]> };
    }).mock.calls;
    expect(calls[0][1].operationId).toBe(calls[1][1].operationId);
    expect(calls[0][1].payload.record.id).toBe(sessionId);
    const journals = TestBed.inject(DockSnapshotPersistenceService).getFocusCloseJournals('user-1');
    expect(journals).toEqual([
      expect.objectContaining({
        sessionId,
        operationId: calls[0][1].operationId,
      }),
    ]);
  });

  it('recovers the exact failed Focus close after rebuilding the engine from its stored snapshot', async () => {
    seedTask('A');
    await service.dockTask('A', 'combo-select', { zoneSource: 'manual' });
    await expect(service.toggleFocusMode()).resolves.toBe(true);
    const closedSessionId = service.focusSessionId();
    const enqueue = mockActionQueue.enqueueDurablyForOwner;
    enqueue.mockClear();
    enqueue.mockRejectedValueOnce(new Error('queue write failed'))
      .mockRejectedValueOnce(new Error('queue write failed again'));
    await expect(service.toggleFocusMode()).resolves.toBe(true);
    expect(enqueue).toHaveBeenCalledTimes(2);
    const original = structuredClone(enqueue.mock.calls[0][1]);
    expect(enqueue.mock.calls[1][1]).toEqual(original);
    const persistence = TestBed.inject(DockSnapshotPersistenceService);
    const snapshotKey = persistence.localCacheKey('user-1');
    const { get } = await import('idb-keyval');
    await expect(get(snapshotKey)).resolves.toMatchObject({
      focusMode: false,
      session: { focusSessionId: closedSessionId },
      localFocusCloseJournal: [{ operationId: original.operationId, record: original.payload.record }],
    });

    TestBed.resetTestingModule();
    enqueue.mockClear();
    service = createEngine();
    vi.spyOn(TestBed.inject(QueueBackupService), 'readReloadWitness').mockResolvedValue({
      status: 'verified',
      actionQueue: { status: 'verified-absent' },
      deadLetters: { status: 'verified-absent' },
      focusConflictArchive: null,
    });
    await vi.advanceTimersByTimeAsync(10);

    expect(service.focusMode()).toBe(false);
    expect(service.exportSnapshot().session.focusSessionId).toBe(closedSessionId);
    expect(enqueue).toHaveBeenCalledExactlyOnceWith('user-1', original);
    expect(TestBed.inject(DockSnapshotPersistenceService).getFocusCloseJournals('user-1')).toEqual([]);
    expect(await get(snapshotKey)).toMatchObject({ localFocusCloseJournal: [{
      kind: 'focus-close-settlement', disposition: 'queued', original: { operationId: original.operationId },
    }] });
  });

  it('marks a real post-close edit before returning and hands it off before starting Focus again', async () => {
    seedTask('A');
    await service.dockTask('A', 'combo-select', { zoneSource: 'manual' });
    await expect(service.toggleFocusMode()).resolves.toBe(true);
    await expect(service.toggleFocusMode()).resolves.toBe(true);
    const closedSessionId = service.exportSnapshot().session.focusSessionId;
    expect(closedSessionId).toBeTruthy();
    const queue = mockActionQueue.enqueueDurablyForOwner;
    queue.mockClear();
    // A real preference edit still owes a durable terminal push, unlike panel visibility.
    const nextMute = !service.muteWaitTone();
    await expect(service.toggleMuteWaitTone()).resolves.toBe(true);
    const persistence = TestBed.inject(DockSnapshotPersistenceService);
    const { get } = await import('idb-keyval');
    const key = persistence.localCacheKey('user-1');
    await expect(get(key)).resolves.toMatchObject({ muteWaitTone: nextMute,
      localPendingTerminalPush: { sessionId: closedSessionId } });

    TestBed.resetTestingModule();
    service = createEngine();
    await vi.advanceTimersByTimeAsync(10);
    expect(service.exportSnapshot().session.focusSessionId).toBe(closedSessionId);
    queue.mockRejectedValueOnce(new Error('local handoff unavailable'));
    await expect(service.toggleFocusMode()).resolves.toBe(false);
    await expect(get(key)).resolves.toMatchObject({ localPendingTerminalPush: { sessionId: closedSessionId } });
    vi.spyOn(TestBed.inject(QueueBackupService), 'readReloadWitness').mockResolvedValue({
      status: 'verified', actionQueue: { status: 'verified-absent' },
      deadLetters: { status: 'verified-absent' }, focusConflictArchive: null,
    });
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(get(key)).resolves.not.toHaveProperty('localPendingTerminalPush');
    await expect(service.toggleFocusMode()).resolves.toBe(true);
    expect(queue).toHaveBeenCalledWith('user-1', expect.objectContaining({ entityId: closedSessionId,
      payload: expect.objectContaining({ record: expect.objectContaining({ snapshot: expect.objectContaining({ muteWaitTone: nextMute }) }) }),
    }));
    expect(service.focusSessionId()).not.toBe(closedSessionId);
  });

  it('rolls back Focus exit when the durable close snapshot cannot be written', async () => {
    seedTask('A');
    await service.dockTask('A', 'combo-select', { zoneSource: 'manual' });
    await expect(service.toggleFocusMode()).resolves.toBe(true);
    const persistence = TestBed.inject(DockSnapshotPersistenceService);
    vi.spyOn(persistence, 'persistImmediateSnapshot').mockResolvedValueOnce(false);
    mockActionQueue.enqueueDurablyForOwner.mockClear();

    await expect(service.toggleFocusMode()).resolves.toBe(false);

    expect(service.focusMode()).toBe(true);
    expect(service.focusingEntry()?.taskId).toBe('A');
    expect(mockActionQueue.enqueueDurablyForOwner).not.toHaveBeenCalled();
  });

  it('exiting Focus keeps the ended session ID so cloud sync updates the original session', async () => {
    seedTask('A');
    await service.dockTask('A', 'combo-select', { zoneSource: 'manual' });

    await expect(service.toggleFocusMode()).resolves.toBe(true);
    const startedSessionId = service.focusSessionId();
    expect(startedSessionId).toBeTruthy();

    await expect(service.toggleFocusMode()).resolves.toBe(true);

    const snapshot = service.exportSnapshot();
    expect(snapshot.focusMode).toBe(false);
    expect(snapshot.focusSessionState).toBeNull();
    expect(snapshot.session.focusSessionId).toBe(startedSessionId);
    expect(snapshot.session.focusSessionStartedAt).toBeTypeOf('number');
    // Public Focus identity is fenced to the active session; the ended ID stays in the snapshot.
    expect(service.focusSessionId()).toBeNull();

    await expect(service.toggleFocusMode()).resolves.toBe(true);
    expect(service.focusSessionId()).toBeTruthy();
    expect(service.focusSessionId()).not.toBe(startedSessionId);
  });

  it('first suspend should fall back to relaxed wait-fit recommendations when strict groups are empty', async () => {
    seedTask('A');
    seedTask('B');

    await service.dockTask('A', 'combo-select', { expectedMinutes: 60, load: 'high', zoneSource: 'manual' });
    await service.dockTask('B', 'backup', { expectedMinutes: 120, load: 'high', zoneSource: 'manual' });
    service.toggleFocusMode();
    service.switchToTask('A');

    service.suspendTask('A', 30);

    const pending = service.pendingDecision();
    const candidateIds = pending?.candidateGroups.flatMap(group => group.taskIds) ?? [];
    expect(candidateIds).toContain('B');
    expect(pending).not.toBeNull();
  });

  it('first suspend should escalate to ignore-wait recommendations when relaxed groups are still empty', async () => {
    seedTask('A');
    seedTask('B');

    await service.dockTask('A', 'combo-select', { expectedMinutes: 60, load: 'high', zoneSource: 'manual' });
    await service.dockTask('B', 'backup', { expectedMinutes: 200, load: 'high', zoneSource: 'manual' });
    service.toggleFocusMode();
    service.switchToTask('A');

    service.suspendTask('A', 30);

    const pending = service.pendingDecision();
    const candidateIds = pending?.candidateGroups.flatMap(group => group.taskIds) ?? [];
    expect(candidateIds).toContain('B');
    expect(pending).not.toBeNull();
  });

  it('after B completes, the next visible console card takes over before recommendations', async () => {
    seedTask('A');
    seedTask('B');
    seedTask('C');
    seedTask('D');

    const waitStartedAt = new Date(Date.now() - 60 * 1000).toISOString();
    service.restoreSnapshot({
      version: 4,
      entries: [
        {
          taskId: 'A',
          title: 'A',
          sourceProjectId: 'project-1',
          status: 'suspended_waiting',
          load: 'high',
          expectedMinutes: 120,
          waitMinutes: 30,
          waitStartedAt,
          lane: 'combo-select',
          zoneSource: 'manual',
          isMain: true,
          dockedOrder: 0,
          detail: '',
          sourceKind: 'project-task',
          systemSelected: false,
          recommendedScore: null,
        },
        {
          taskId: 'B',
          title: 'B',
          sourceProjectId: 'project-1',
          status: 'focusing',
          load: 'low',
          expectedMinutes: 10,
          waitMinutes: null,
          waitStartedAt: null,
          lane: 'combo-select',
          zoneSource: 'manual',
          isMain: false,
          dockedOrder: 1,
          detail: '',
          sourceKind: 'project-task',
          systemSelected: false,
          recommendedScore: null,
        },
        {
          taskId: 'C',
          title: 'C',
          sourceProjectId: 'project-1',
          status: 'pending_start',
          load: 'low',
          expectedMinutes: 5,
          waitMinutes: null,
          waitStartedAt: null,
          lane: 'combo-select',
          zoneSource: 'manual',
          isMain: false,
          dockedOrder: 2,
          detail: '',
          sourceKind: 'project-task',
          systemSelected: false,
          recommendedScore: null,
        },
        {
          taskId: 'D',
          title: 'D',
          sourceProjectId: 'project-1',
          status: 'pending_start',
          load: 'high',
          expectedMinutes: 6,
          waitMinutes: null,
          waitStartedAt: null,
          lane: 'backup',
          zoneSource: 'manual',
          isMain: false,
          dockedOrder: 3,
          detail: '',
          sourceKind: 'project-task',
          systemSelected: false,
          recommendedScore: null,
        },
      ],
      focusMode: true,
      isDockExpanded: true,
      muteWaitTone: false,
      session: {
        firstDragIntervened: true,
        focusBlurOn: true,
        focusScrimOn: true,
        mainTaskId: 'B',
        comboSelectIds: ['D'],
        backupIds: [],
      },
      firstDragDone: true,
      dailySlots: [],
      suspendChainRootTaskId: 'A',
      suspendRecommendationLocked: true,
      pendingDecision: null,
      dailyResetDate: '2026-02-25',
      savedAt: new Date().toISOString(),
    });

    service.completeTask('B');
    await Promise.resolve();
    await Promise.resolve();

    expect(service.focusingEntry()?.taskId).toBe('D');
    expect(service.pendingDecision()).toBeNull();
    expect(service.consoleVisibleEntries().some(entry => entry.taskId === 'A')).toBe(false);
  });

  const registerExtendedSpecs = (): void => {
    const context = {
      service: () => service,
      seedTask,
      taskMap,
      taskProjectMap,
      mockActionQueue,
      mockBlackBoxService,
      mockFocusAttention,
      mockFocusHudWindow,
      mockFocusPreferenceService,
      mockTaskOps,
      mockTaskStore,
      mockToast,
      testBed: TestBed,
    };

    registerDockEngineFocusSessionSpecs(context);
    registerDockEngineCommandCenterSpecs(context);
    registerDockEngineConsoleCompletionSpecs(context);
    registerDockEngineRoutineLifecycleSpecs(context);
    registerDockEngineSnapshotPreferenceSpecs(context);
    registerDockEngineRestAndAttentionSpecs(context);
  };

  registerExtendedSpecs();
});
