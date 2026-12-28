import { ComponentFixture, TestBed } from '@angular/core/testing';
import { computed, signal } from '@angular/core';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ParkingDockComponent } from '../parking-dock.component';
import { DockPlannerQuickEditComponent } from './dock-planner-quick-edit.component';
import { DockMobileDrawerComponent } from './dock-mobile-drawer.component';
const parkingDockStyles = readFileSync(resolve(process.cwd(), 'src/app/features/parking/parking-dock.component.scss'), 'utf8');
import { DockConsoleStackComponent } from './dock-console-stack.component';
import { DockEngineService } from '../../../../services/dock-engine.service';
import { DynamicModalService } from '../../../../services/dynamic-modal.service';
import { ActionQueueService } from '../../../../services/action-queue.service';
import { WorkspaceModalCoordinatorService } from '../../../../services/workspace-modal-coordinator.service';
import { FocusDockLeaderService } from '../../../../services/focus-dock-leader.service';
import { ProjectStateService } from '../../../../services/project-state.service';
import { GateService } from '../../../../services/gate.service';
import { PerformanceTierService } from '../../../../services/performance-tier.service';
import { FocusHudWindowService } from '../../../../services/focus-hud-window.service';
import { ToastService } from '../../../../services/toast.service';
import { ModalLoaderService } from '../../../core/services/modal-loader.service';
import { ProjectStore, TaskStore } from '../../../core/state/stores';
import { PARKING_CONFIG } from '../../../../config/parking.config';
import { UiStateService } from '../../../../services/ui-state.service';
import { resolveDockFocusChromePhase } from '../../../../utils/dock-focus-phase';
import type { Project } from '../../../../models';
import { KnowledgeAnchorComponent } from '../../../shared/components/knowledge-anchor/knowledge-anchor.component';
import { KnowledgeAnchorStubComponent } from '../../../../tests/stubs/knowledge-anchor.stub';
import {
  registerParkingDockHudSpecs,
  type ParkingDockHudSpecContext,
} from './parking-dock-hud.spec-helpers';
import {
  registerParkingDockDropPlannerSpecs,
  type ParkingDockDropPlannerSpecContext,
} from './parking-dock-drop-planner.spec-helpers';
import {
  registerParkingDockFocusExitSpecs,
  type ParkingDockFocusExitSpecContext,
} from './parking-dock-focus-exit.spec-helpers';

import {
  DockEntry,
  DockPendingDecision,
  DockPendingDecisionEntry,
  StatusMachineEntry,
  DailySlotEntry,
  DockFocusTransitionState,
} from '../../../../models/parking-dock';

type MockDockEntry = Partial<DockEntry>
  & Pick<DockEntry, 'taskId' | 'title' | 'status' | 'load' | 'lane' | 'isMain'>;

type MockPendingDecision = Partial<DockPendingDecision>
  & Pick<DockPendingDecision, 'reason'>;

type MockPendingDecisionEntry = Partial<DockPendingDecisionEntry>
  & Pick<DockPendingDecisionEntry, 'taskId' | 'title' | 'lane' | 'load' | 'expectedMinutes' | 'recommendedScore'>;

describe('ParkingDockComponent v4', () => {
  it('uses night-pine surfaces for the ordinary dark dock shell and cards', () => {
    expect(parkingDockStyles).toContain(':host-context([data-color-mode="dark"]) .dock-bar:not(.focus-session-active) {');
    expect(parkingDockStyles).toContain('--dock-surface: var(--dock-palette-drawer)');
    expect(parkingDockStyles).toContain('--dock-text: var(--dock-palette-ink)');
    expect(parkingDockStyles).toContain('--dock-main-surface: var(--dock-palette-rail)');
    expect(parkingDockStyles).toContain('--dock-secondary-surface: var(--dock-palette-rail)');
  });

  let fixture: ComponentFixture<ParkingDockComponent>;
  let component: ParkingDockComponent;
  let uiState: UiStateService;

  const dockedEntries = signal<MockDockEntry[]>([]);
  const focusMode = signal(false);
  const focusScrimOn = signal(true);
  const focusSessionId = signal<string | null>('focus-session-1');
  const deadLetterQueue = signal<Array<{ action: { entityType: string; entityId: string } }>>([]);
  const openDashboard = vi.fn().mockResolvedValue(undefined);
  const focusTransition = signal<DockFocusTransitionState | null>(null);
  const focusChromeRestoring = signal(false);
  const dockExpanded = signal(true);
  const pendingDecision = signal<MockPendingDecision | null>(null);
  const pendingDecisionEntries = signal<MockPendingDecisionEntry[]>([]);
  const statusMachineEntries = signal<StatusMachineEntry[]>([]);
  const muteWaitTone = signal(false);
  const suspendedEntries = signal<DockEntry[]>([]);
  const availableDailySlots = signal<DailySlotEntry[]>([]);
  const highlightedIds = signal<Set<string>>(new Set());
  const firstMainSelectionPending = signal<{ taskId: string; expiresAt: number } | null>(null);
  const fragmentEntryCountdown = signal<number | null>(null);
  const lastRadarInsertedTaskId = signal<string | null>(null);
  const lastRadarEvictedTaskId = signal<string | null>(null);
  const lastExitAction = signal<'save_exit' | 'clear_exit' | 'keep_focus_hide_scrim' | null>(null);
  const editLock = signal(false);
  const tick = signal(0);

  const mockEngine = {
    dockedEntries,
    orderedDockEntries: computed(() => dockedEntries()),
    dockedCount: computed(() => dockedEntries().length),
    consoleEntries: computed(() => dockedEntries().filter(entry => entry.isMain && entry.status !== 'completed')),
    consoleVisibleEntries: computed(() => dockedEntries().filter(entry => entry.isMain && entry.status !== 'completed').slice(0, 4)),
    focusingEntry: computed(
      () => dockedEntries().find(entry => entry.status === 'focusing') ?? null,
    ),
    focusMode,
    focusScrimOn,
    focusSessionId,
    focusTransition,
    focusChromePhase: computed(() =>
      resolveDockFocusChromePhase(
        focusMode(),
        focusTransition(),
        focusScrimOn(),
        focusChromeRestoring(),
      ),
    ),
    dockExpanded,
    pendingDecision,
    pendingDecisionEntries,
    statusMachineEntries,
    muteWaitTone,
    suspendedEntries,
    availableDailySlots,
    highlightedIds,
    firstMainSelectionPending,
    fragmentEntryCountdown,
    lastExitAction,
    lastRadarInsertedTaskId,
    lastRadarEvictedTaskId,
    pendingRadarEviction: signal<string | null>(null),
    flushRadarEviction: vi.fn(),
    editLock,
    tick,
    isFragmentPhase: signal(false),
    isBurnoutActive: signal(false),
    blankPeriodActive: computed(
      () =>
        fragmentEntryCountdown() === null
        && pendingDecision() !== null
        && pendingDecisionEntries().length === 0,
    ),
    fragmentDefenseLevel: signal(1 as 1 | 2 | 3 | 4),
    burnoutTriggeredAt: signal<number | null>(null),
    lastRecommendationGroups: signal([]),
    highLoadCounter: signal({ count: 0, windowStartAt: 0 }),
    restReminderActive: signal(false),
    cumulativeHighLoadMs: signal(0),
    cumulativeLowLoadMs: signal(0),
    fragmentRest: {
      dismissRestReminder: vi.fn(),
      acceptFragmentEntry: vi.fn(),
      skipFragmentEntry: vi.fn(),
      dismissZenMode: vi.fn(),
    },
    dailySlotService: {
      completeDailySlot: vi.fn(),
      removeDailySlot: vi.fn(),
      addDailySlot: vi.fn(),
    },
    comboSelectEntries: signal([]),
    backupEntries: signal([]),
    toggleFocusMode: vi.fn(() => {
      focusMode.update(value => !value);
      return Promise.resolve(true);
    }),
    toggleFocusScrim: vi.fn(() => {
      focusScrimOn.update(value => !value);
      return Promise.resolve(true);
    }),
    setFocusScrim: vi.fn((on: boolean) => { focusScrimOn.set(on); return Promise.resolve(true); }),
    beginFocusTransition: vi.fn((state: DockFocusTransitionState) => focusTransition.set(state)),
    endFocusTransition: vi.fn(() => focusTransition.set(null)),
    beginFocusChromeRestore: vi.fn((durationMs: number = PARKING_CONFIG.DOCK_ANIMATION_MS) => {
      focusChromeRestoring.set(true);
      setTimeout(() => focusChromeRestoring.set(false), durationMs);
    }),
    clearFocusChromeRestore: vi.fn(() => focusChromeRestoring.set(false)),
    holdNonCriticalWork: vi.fn(),
    setDockExpanded: vi.fn((expanded: boolean, _options?: { persistPreference?: boolean }) => {
      dockExpanded.set(expanded);
      return Promise.resolve(true);
    }),
    choosePendingDecisionCandidate: vi.fn(),
    cancelPendingDecisionAutoPromote: vi.fn(),
    toggleMuteWaitTone: vi.fn(),
    createInDock: vi.fn((): Promise<string | null> => Promise.resolve('dock-created')),
    completeTask: vi.fn(),
    suspendTask: vi.fn(),
    switchToTask: vi.fn().mockResolvedValue(true),
    insertToConsoleFromRadar: vi.fn(),
    dockTaskFromExternalDrag: vi.fn(() => true),
    dockTask: vi.fn(() => true),
    removeFromDock: vi.fn(),
    setMainTask: vi.fn(),
    overrideFirstMainTask: vi.fn(),
    markExitAction: vi.fn((action: 'save_exit' | 'clear_exit' | 'keep_focus_hide_scrim') => {
      lastExitAction.set(action);
    }),
    clearDockForExit: vi.fn(() => {
      dockedEntries.set([]);
      statusMachineEntries.set([]);
    }),
    finalizeClearDockForExit: vi.fn(),
    getInlineArchiveCandidates: vi.fn(() => []),
    archiveInlineEntriesToActiveProject: vi.fn(() => ({ converted: 0, failed: 0 })),
    reorderDockEntries: vi.fn(),
    toggleLoad: vi.fn(),
    setExpectedTime: vi.fn(),
    setWaitTime: vi.fn(),
    setDetail: vi.fn(),
    acquireDockEditLock: vi.fn(() => editLock.set(true)),
    releaseDockEditLock: vi.fn(() => editLock.set(false)),
  };

  const mockTaskStore = {
    getTask: vi.fn((id: string) => ({ id, status: 'active' })),
  };

  const mockFocusLeader = {
    isLeader: signal(true),
    isFollower: signal(false),
    isReadOnlyFollower: signal(false),
    tryTakeover: vi.fn(() => true),
  };

  const mockPerformanceTier = {
    tier: signal<'T0' | 'T1' | 'T2'>('T0'),
    isTier1Plus: signal(false),
    isTier2: signal(false),
    lastMeasuredFps: signal(60),
    startMeasuring: vi.fn(),
    stopMeasuring: vi.fn(),
  };

  const mockGateService = {
    isActive: signal(false),
  };

  const mockFocusHudWindow = {
    isActive: signal(false),
    isSupported: signal(true),
    open: vi.fn().mockResolvedValue(true),
    close: vi.fn().mockResolvedValue(undefined),
  };

  const mockProjectStore = {
    projects: signal<Project[]>([]),
  };

  const mockProjectState = {
    captureActiveProjectOwner: vi.fn(() => ({ projectId: 'project-1', generation: 1 })),
    isActiveProjectOwnerCurrent: vi.fn(() => true),
  };

  const mockModalLoader = {
    loadSettingsModal: vi.fn().mockResolvedValue(ParkingDockComponent),
  };

  const mockDynamicModal = {
    open: vi.fn(),
    close: vi.fn(),
  };

  const mockToast = {
    info: vi.fn<(title: string, message: string | undefined, options?: { action: { label: string; onClick: () => void } }) => void>(),
    error: vi.fn(),
    warning: vi.fn(),
  };

  // 组件模板和依赖较重，共享测试 lane 下 compileComponents 可能超过默认 1s hookTimeout。
  beforeEach(async () => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    dockedEntries.set([]);
    focusMode.set(false);
    focusScrimOn.set(true);
    focusSessionId.set('focus-session-1');
    focusTransition.set(null);
    mockProjectState.isActiveProjectOwnerCurrent.mockReturnValue(true);
    focusChromeRestoring.set(false);
    dockExpanded.set(true);
    pendingDecision.set(null);
    pendingDecisionEntries.set([]);
    statusMachineEntries.set([]);
    muteWaitTone.set(false);
    suspendedEntries.set([]);
    availableDailySlots.set([]);
    highlightedIds.set(new Set());
    firstMainSelectionPending.set(null);
    fragmentEntryCountdown.set(null);
    lastRadarInsertedTaskId.set(null);
    lastRadarEvictedTaskId.set(null);
    lastExitAction.set(null);
    editLock.set(false);
    tick.set(0);
    mockFocusLeader.isLeader.set(true);
    mockFocusLeader.isFollower.set(false);
    mockFocusLeader.isReadOnlyFollower.set(false);
    mockFocusLeader.tryTakeover.mockClear();
    mockPerformanceTier.tier.set('T0');
    mockGateService.isActive.set(false);
    mockEngine.isFragmentPhase.set(false);
    mockEngine.isBurnoutActive.set(false);
    mockEngine.fragmentDefenseLevel.set(1);
    mockEngine.restReminderActive.set(false);
    mockEngine.cumulativeHighLoadMs.set(0);
    mockEngine.cumulativeLowLoadMs.set(0);
    mockFocusHudWindow.isActive.set(false);
    mockFocusHudWindow.isSupported.set(true);
    mockFocusHudWindow.open.mockClear();
    mockFocusHudWindow.open.mockResolvedValue(true);
    mockFocusHudWindow.close.mockClear();
    mockModalLoader.loadSettingsModal.mockResolvedValue(ParkingDockComponent);
    mockDynamicModal.open.mockClear();
    deadLetterQueue.set([]);
    openDashboard.mockClear();
    mockDynamicModal.close.mockClear();
    mockToast.error.mockClear();
    mockToast.warning.mockClear();

    // Vitest JIT does not extract signal input/output metadata; AOT does.
    const drawerDef = (DockMobileDrawerComponent as unknown as { ɵcmp: { inputs: Record<string, unknown>; outputs: Record<string, string> } }).ɵcmp;
    drawerDef.inputs = { ...drawerDef.inputs };
    drawerDef.outputs = { ...drawerDef.outputs };
    for (const name of ['entries', 'projects', 'focusActive', 'showTrigger', 'interactive', 'readOnly', 'allowReadOnlyFocusRequest', 'activeView']) drawerDef.inputs[name] = [name, 1, null];
    for (const name of ['taskConfirmed', 'focusRequested', 'createRequested', 'dismissed']) drawerDef.outputs[name] = name;
    await TestBed.configureTestingModule({
      imports: [ParkingDockComponent, DockPlannerQuickEditComponent, DockMobileDrawerComponent],
      providers: [
        { provide: DockEngineService, useValue: mockEngine },
        { provide: TaskStore, useValue: mockTaskStore },
        { provide: ProjectStore, useValue: mockProjectStore },
        { provide: FocusDockLeaderService, useValue: mockFocusLeader },
        { provide: ProjectStateService, useValue: mockProjectState },
        { provide: GateService, useValue: mockGateService },
        { provide: ModalLoaderService, useValue: mockModalLoader },
        { provide: DynamicModalService, useValue: mockDynamicModal },
        { provide: ActionQueueService, useValue: { deadLetterQueue } },
        { provide: WorkspaceModalCoordinatorService, useValue: { openDashboard } },
        { provide: PerformanceTierService, useValue: mockPerformanceTier },
        { provide: FocusHudWindowService, useValue: mockFocusHudWindow },
        { provide: ToastService, useValue: mockToast },
      ],
    })
      .overrideComponent(ParkingDockComponent, {
        add: { imports: [DockMobileDrawerComponent] },
      })
      .overrideComponent(DockConsoleStackComponent, {
        remove: { imports: [KnowledgeAnchorComponent] },
        add: { imports: [KnowledgeAnchorStubComponent] },
      })
      .compileComponents();

    fixture = TestBed.createComponent(ParkingDockComponent);
    component = fixture.componentInstance;
    uiState = TestBed.inject(UiStateService);
    uiState.isMobile.set(false);
    fixture.detectChanges();
  }, 5000);

  afterEach(() => {
    fixture?.destroy();
    vi.runOnlyPendingTimers();
    vi.useRealTimers();
  });

  function getHudSpecContext(): ParkingDockHudSpecContext {
    return {
      fixture,
      component,
      uiState,
      focusMode,
      focusScrimOn,
      statusMachineEntries,
      pendingDecision,
      pendingDecisionEntries,
      mockEngine,
      mockFocusHudWindow,
      mockToast,
    };
  }

  function getDropPlannerSpecContext(): ParkingDockDropPlannerSpecContext {
    return {
      fixture,
      component,
      dockedEntries,
      focusMode,
      focusScrimOn,
      mockEngine,
    };
  }

  function getFocusExitSpecContext(): ParkingDockFocusExitSpecContext {
    return {
      fixture,
      component,
      uiState,
      dockedEntries,
      focusMode,
      focusScrimOn,
      focusTransition,
      statusMachineEntries,
      firstMainSelectionPending,
      mockEngine,
      mockPerformanceTier,
    };
  }

  it('createTask should create in dock with blackbox ownership semantics', async () => {
    component.newTaskTitle = 'New Task';
    component.newTaskDetail = 'Task detail';
    component.newTaskLane = 'backup';
    component.newTaskLoad = 'high';
    component.newTaskExpectedMinutes = '25';
    component.newTaskWaitMinutes = '5';

    await component.createTask();

    expect(mockEngine.createInDock).toHaveBeenCalledWith('New Task', 'backup', 'high', {
      expectedMinutes: 25,
      waitMinutes: 5,
      detail: 'Task detail',
    });
  });

  it('createTask should ignore duplicate triggers while the first create is pending', async () => {
    component.newTaskTitle = 'New Task';
    let resolveCreate: (value: string | null) => void = () => undefined;
    mockEngine.createInDock.mockReturnValueOnce(new Promise<string | null>(resolve => {
      resolveCreate = resolve;
    }));

    const firstCreate = component.createTask();
    await component.createTask();

    expect(mockEngine.createInDock).toHaveBeenCalledTimes(1);

    resolveCreate('dock-created');
    await firstCreate;
    expect(component.inlineDockCreatePending()).toBe(false);
  });

  it('onBackdropClick should not change focus or scrim state when no transient surface is open', () => {
    focusMode.set(true);
    focusScrimOn.set(true);
    fixture.detectChanges();

    component.onBackdropClick();

    expect(mockEngine.toggleFocusScrim).not.toHaveBeenCalled();
    expect(mockEngine.toggleFocusMode).not.toHaveBeenCalled();
    expect(focusMode()).toBe(true);
    expect(focusScrimOn()).toBe(true);
  });

  it('onBackdropClick should close planner quick edit before touching focus state', () => {
    dockedEntries.set([
      {
        taskId: 'task-planner-open',
        title: 'Planner Open Task',
        status: 'pending_start',
        load: 'low',
        lane: 'backup',
        expectedMinutes: null,
        waitMinutes: null,
        isMain: false,
      },
    ]);
    focusMode.set(true);
    focusScrimOn.set(true);
    component.togglePlannerQuickEdit('task-planner-open');
    fixture.detectChanges();

    component.onBackdropClick();

    expect(component.isPlannerQuickEditOpen('task-planner-open')).toBe(false);
    expect(mockEngine.toggleFocusMode).not.toHaveBeenCalled();
    expect(mockEngine.toggleFocusScrim).not.toHaveBeenCalled();
  });

  it('onBackdropClick should close the help overlay before touching focus state', () => {
    focusMode.set(true);
    focusScrimOn.set(true);
    component.toggleHelpOverlay();
    fixture.detectChanges();

    component.onBackdropClick();
    fixture.detectChanges();

    expect(component.helpFeedback.showHelpOverlay()).toBe(false);
    expect(fixture.nativeElement.querySelector('[data-testid="dock-v3-help-overlay"]')).toBeNull();
  });

  it('should render full-mode advanced controls and drop-zone by default', () => {
    fixture.detectChanges();

    expect(fixture.nativeElement.querySelector('[data-testid="dock-v3-create-toggle"]')).toBeTruthy();
    expect(fixture.nativeElement.querySelector('[data-testid="dock-v3-drop-zone"]')).toBeTruthy();
  });

  it('should hide inline create controls while focus scrim is enabled and restore them after scrim is closed', () => {
    fixture.detectChanges();
    component.toggleNewTaskForm();
    fixture.detectChanges();

    expect(component.showNewTaskForm()).toBe(true);
    expect(fixture.nativeElement.querySelector('[data-testid="dock-v3-create-toggle"]')).toBeTruthy();
    expect(fixture.nativeElement.querySelector('.new-task-form')).toBeTruthy();

    focusMode.set(true);
    focusScrimOn.set(true);
    fixture.detectChanges();

    expect(component.showNewTaskForm()).toBe(false);
    expect(fixture.nativeElement.querySelector('[data-testid="dock-v3-create-toggle"]')).toBeNull();
    expect(fixture.nativeElement.querySelector('.new-task-form')).toBeNull();

    focusScrimOn.set(false);
    fixture.detectChanges();

    expect(fixture.nativeElement.querySelector('[data-testid="dock-v3-create-toggle"]')).toBeTruthy();
  });

  registerParkingDockDropPlannerSpecs(getDropPlannerSpecContext);
  registerParkingDockFocusExitSpecs(getFocusExitSpecContext);
  it('focus takeover should raise the dock host above workspace chrome', () => {
    focusMode.set(true);
    focusScrimOn.set(true);
    fixture.detectChanges();

    expect(component.focusHostZIndex()).toBe('60');
    expect((fixture.nativeElement as HTMLElement).style.zIndex).toBe('60');

    focusMode.set(false);
    fixture.detectChanges();
    expect(component.focusHostZIndex()).toBeNull();
  });

  it('sidebar offset should stay anchored to the content area during focus takeover and save-exit recovery', () => {
    uiState.isMobile.set(false);
    uiState.sidebarOpen.set(true);
    uiState.sidebarWidth.set(320);

    expect(component.sidebarEffectiveWidth()).toBe(320);

    focusMode.set(true);
    focusScrimOn.set(true);
    fixture.detectChanges();

    expect(component.sidebarEffectiveWidth()).toBe(320);
    expect(component.dockCenterLeft()).toBe('calc(50% + 160px)');

    focusMode.set(false);
    focusTransition.set({ phase: 'exiting' });
    fixture.detectChanges();

    expect(component.sidebarEffectiveWidth()).toBe(320);
    expect(component.dockCenterLeft()).toBe('calc(50% + 160px)');
  });

  it('should render fragment countdown overlay and wire accept/skip actions', () => {
    focusMode.set(true);
    fragmentEntryCountdown.set(8);
    fixture.detectChanges();

    expect(fixture.nativeElement.querySelector('[data-testid="fragment-countdown-number"]')?.textContent).toContain('8s');

    fixture.nativeElement.querySelector('[data-testid="fragment-countdown-skip"]')?.click();
    expect(mockEngine.fragmentRest.skipFragmentEntry).toHaveBeenCalledTimes(1);

    fixture.nativeElement.querySelector('[data-testid="fragment-countdown-accept"]')?.click();
    expect(mockEngine.fragmentRest.acceptFragmentEntry).toHaveBeenCalledTimes(1);
  });

  it('createBackupTaskFromFab should add low-load backup task', () => {
    component.createBackupTaskFromFab();
    expect(mockEngine.createInDock).toHaveBeenCalledWith('新备选任务', 'backup', 'low');
  });

  it('focus scrim should still allow planner quick edit and backup FAB actions', () => {
    dockedEntries.set([
      {
        taskId: 'focus-planner',
        title: 'Focus Planner',
        status: 'pending_start',
        load: 'low',
        lane: 'backup',
        expectedMinutes: null,
        waitMinutes: null,
        isMain: false,
      },
    ]);
    focusMode.set(true);
    focusScrimOn.set(true);
    fixture.detectChanges();

    component.togglePlannerQuickEdit('focus-planner');
    component.createBackupTaskFromFab();

    expect(component.isPlannerQuickEditOpen('focus-planner')).toBe(true);
    expect(mockEngine.createInDock).toHaveBeenCalledWith('新备选任务', 'backup', 'low');
  });

  it('read-only follower should block planner quick edit and backup FAB actions', () => {
    dockedEntries.set([
      {
        taskId: 'read-only-planner',
        title: 'Read Only Planner',
        status: 'pending_start',
        load: 'low',
        lane: 'backup',
        expectedMinutes: null,
        waitMinutes: null,
        isMain: false,
      },
    ]);
    mockFocusLeader.isReadOnlyFollower.set(true);
    fixture.detectChanges();

    component.togglePlannerQuickEdit('read-only-planner');
    component.createBackupTaskFromFab();

    expect(component.isPlannerQuickEditOpen('read-only-planner')).toBe(false);
    expect(mockEngine.createInDock).not.toHaveBeenCalledWith('新备选任务', 'backup', 'low');
  });

  it('mobile mode should switch planner to sheet presentation and lift the semicircle above the safe area', () => {
    uiState.isMobile.set(true);
    fixture.detectChanges();

    expect(component.planner.presentation()).toBe('sheet');
    expect(component.dockSemicircleBottomInset()).toBe(component.dockBottomInset);
  });

  it('mobile dock drawer previews a candidate without switching until confirmed', () => {
    uiState.isMobile.set(true);
    uiState.activeView.set('text');
    dockExpanded.set(false);
    dockedEntries.set([
      { taskId: 'current', title: '当前任务', status: 'focusing', load: 'low', lane: 'combo-select', isMain: true },
      { taskId: 'candidate', title: '候选任务', status: 'pending_start', load: 'low', lane: 'combo-select', isMain: false, expectedMinutes: 25 },
      { taskId: 'waiting', title: '等待任务', status: 'suspended_waiting', load: 'low', lane: 'backup', isMain: false, waitMinutes: 10 },
    ]);
    fixture.detectChanges();

    expect(fixture.nativeElement.querySelector('[data-testid="dock-v3-mobile-drawer-trigger"]')).toBeTruthy();
    expect(fixture.nativeElement.querySelector('[data-testid="dock-v3-semicircle"]')).toBeNull();
    expect(fixture.nativeElement.querySelector('[data-testid="dock-v3-panel"]')).toBeNull();
    fixture.nativeElement.querySelector('[data-testid="dock-v3-mobile-drawer-trigger"]')?.click();
    fixture.detectChanges();
    expect(dockExpanded()).toBe(false);
    expect(fixture.nativeElement.querySelector('[aria-label="当前主任务"] [data-task-id="current"]')).toBeTruthy();
    expect(fixture.nativeElement.querySelector('[aria-label="可行动候选"] [data-task-id="candidate"]')).toBeTruthy();
    expect(fixture.nativeElement.querySelector('[aria-label="等待中与待命任务"] [data-task-id="waiting"]')).toBeTruthy();

    fixture.nativeElement.querySelector('[data-task-id="candidate"]')?.click();
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('[data-testid="dock-v3-mobile-task-preview"]')?.textContent).toContain('候选任务');
    expect(mockEngine.setMainTask).not.toHaveBeenCalled();

    fixture.nativeElement.querySelector('[data-testid="dock-v3-mobile-preview-promote"]')?.click();
    fixture.detectChanges();
    expect(mockEngine.switchToTask).toHaveBeenCalledWith('candidate');
    expect(component.mobileDockPreviewTaskId()).toBeNull();
  });

  it('mobile dock continuing the current task enters Focus without reassigning it', () => {
    uiState.isMobile.set(true);
    uiState.activeView.set('text');
    dockExpanded.set(false);
    dockedEntries.set([
      { taskId: 'current', title: '当前任务', status: 'focusing', load: 'low', lane: 'combo-select', isMain: true },
      { taskId: 'candidate', title: '候选任务', status: 'pending_start', load: 'low', lane: 'combo-select', isMain: false },
    ]);
    fixture.detectChanges();
    const focusRequest = vi.spyOn(component, 'onFocusSessionToggle');

    fixture.nativeElement.querySelector('[data-testid="dock-v3-mobile-drawer-trigger"]')?.click();
    fixture.detectChanges();
    fixture.nativeElement.querySelector('[data-task-id="current"]')?.click();
    fixture.detectChanges();
    fixture.nativeElement.querySelector('[data-testid="dock-v3-mobile-preview-promote"]')?.click();
    fixture.detectChanges();

    expect(focusRequest).toHaveBeenCalledTimes(1);
    expect(mockEngine.switchToTask).not.toHaveBeenCalledWith('current');
    expect(component.mobileDockPreviewTaskId()).toBeNull();
  });

  it('gate active should block dock expansion and focus session toggle', async () => {
    mockGateService.isActive.set(true);
    mockEngine.setDockExpanded.mockClear();
    mockEngine.toggleFocusMode.mockClear();

    await component.toggleDockExpanded();
    component.onFocusSessionToggle();

    expect(mockEngine.setDockExpanded).not.toHaveBeenCalled();
    expect(mockEngine.toggleFocusMode).not.toHaveBeenCalled();
  });

  it('collapsing a leader Focus dock clears the scrim before hiding the dock and keeps Focus active', async () => {
    focusMode.set(true);
    focusScrimOn.set(true);
    dockExpanded.set(true);
    const order: string[] = [];
    mockEngine.setFocusScrim.mockImplementationOnce(async (on: boolean) => {
      order.push('scrim');
      focusScrimOn.set(on);
      return true;
    });
    mockEngine.setDockExpanded.mockImplementationOnce(async (expanded: boolean) => {
      order.push('dock');
      dockExpanded.set(expanded);
      return true;
    });

    await component.toggleDockExpanded();

    expect(order).toEqual(['scrim', 'dock']);
    expect(mockEngine.setFocusScrim).toHaveBeenCalledWith(false, 'focus-session-1');
    expect(mockEngine.setDockExpanded).toHaveBeenCalledWith(false, { persistPreference: true });
    expect(focusMode()).toBe(true);
    expect(focusScrimOn()).toBe(false);
    expect(dockExpanded()).toBe(false);
  });

  it('does not collapse a leader Focus dock when clearing the scrim fails', async () => {
    focusMode.set(true);
    focusScrimOn.set(true);
    dockExpanded.set(true);
    mockEngine.setFocusScrim.mockResolvedValueOnce(false);

    await component.toggleDockExpanded();

    expect(mockEngine.setFocusScrim).toHaveBeenCalledWith(false, 'focus-session-1');
    expect(mockEngine.setDockExpanded).not.toHaveBeenCalled();
    expect(focusMode()).toBe(true);
    expect(focusScrimOn()).toBe(true);
    expect(dockExpanded()).toBe(true);
  });

  it('keeps follower collapse pass-through without clearing scrim', async () => {
    focusMode.set(true);
    focusScrimOn.set(true);
    mockFocusLeader.isReadOnlyFollower.set(true);

    await component.toggleDockExpanded();

    expect(mockEngine.setFocusScrim).not.toHaveBeenCalled();
    expect(mockEngine.setDockExpanded).toHaveBeenCalledWith(false, { persistPreference: true });
  });

  it('keeps mobile dock toggling in the drawer without Focus mutations', async () => {
    focusMode.set(true);
    focusScrimOn.set(true);
    uiState.isMobile.set(true);

    await component.toggleDockExpanded();

    expect(mockEngine.setFocusScrim).not.toHaveBeenCalled();
    expect(mockEngine.setDockExpanded).not.toHaveBeenCalled();
  });

  it('does not apply a stale scrim completion after the project owner changes', async () => {
    focusMode.set(true);
    focusScrimOn.set(true);
    dockExpanded.set(true);
    let ownerCurrent = true;
    let resolveScrim: (value: boolean) => void = () => undefined;
    mockProjectState.isActiveProjectOwnerCurrent.mockImplementation(() => ownerCurrent);
    mockEngine.setFocusScrim.mockReturnValueOnce(new Promise<boolean>(resolve => {
      resolveScrim = resolve;
    }));

    const collapse = component.toggleDockExpanded();
    ownerCurrent = false;
    resolveScrim(true);
    await collapse;

    expect(mockEngine.setDockExpanded).not.toHaveBeenCalled();
    expect(dockExpanded()).toBe(true);
  });

  it('does not apply a stale scrim completion after the Focus session changes', async () => {
    focusMode.set(true);
    focusScrimOn.set(true);
    dockExpanded.set(true);
    let resolveScrim: (value: boolean) => void = () => undefined;
    mockEngine.setFocusScrim.mockReturnValueOnce(new Promise<boolean>(resolve => {
      resolveScrim = resolve;
    }));

    const collapse = component.toggleDockExpanded();
    focusSessionId.set('focus-session-2');
    resolveScrim(true);
    await collapse;

    expect(mockEngine.setDockExpanded).not.toHaveBeenCalled();
    expect(dockExpanded()).toBe(true);
  });

  it('collapsing dock should close planner quick edit through the portal-restoring wrapper', async () => {
    dockExpanded.set(true);
    const closePlannerQuickEdit = vi.spyOn(component, 'closePlannerQuickEdit');

    await component.toggleDockExpanded();

    expect(mockEngine.setDockExpanded).toHaveBeenCalledWith(false, { persistPreference: true });
    expect(closePlannerQuickEdit).toHaveBeenCalledWith(false);
  });

  it('expanding dock should not set hover-expanded when persistence fails', async () => {
    dockExpanded.set(false);
    component.dragDrop.semicircleHoverExpanded.set(false);
    mockEngine.setDockExpanded.mockResolvedValueOnce(false);

    await component.toggleDockExpanded();

    expect(mockEngine.setDockExpanded).toHaveBeenCalledWith(true, { persistPreference: true });
    expect(component.dragDrop.semicircleHoverExpanded()).toBe(false);
  });

  it('scrim toggle should not show feedback when persistence fails', async () => {
    focusMode.set(true);
    focusScrimOn.set(false);
    mockEngine.toggleFocusScrim.mockResolvedValueOnce(false);
    const showDockFeedback = vi.spyOn(component.helpFeedback, 'showDockFeedback');

    await component.onScrimToggle();

    expect(mockEngine.toggleFocusScrim).toHaveBeenCalledTimes(1);
    expect(showDockFeedback).not.toHaveBeenCalled();
  });

  it('HUD settings button should open settings modal anchored to focus routines', async () => {
    focusMode.set(true);
    focusScrimOn.set(true);
    fixture.detectChanges();

    await component.openFocusRoutineSettings();

    expect(mockModalLoader.loadSettingsModal).toHaveBeenCalledTimes(1);
    expect(mockDynamicModal.open).toHaveBeenCalled();
    const [, options] = mockDynamicModal.open.mock.calls[0];
    expect(options.inputs.initialSection).toBe('focus-routines');
  });

  it('follower tab should block focus toggle and allow takeover', () => {
    mockFocusLeader.isReadOnlyFollower.set(true);
    fixture.detectChanges();

    component.onFocusSessionToggle();
    expect(mockEngine.toggleFocusMode).not.toHaveBeenCalled();

    component.takeOverFocusControl();
    expect(mockFocusLeader.tryTakeover).toHaveBeenCalled();
  });

  it('ordinary dock exposes a working Focus entry through the canonical event', () => {
    const listener = vi.fn();
    window.addEventListener('dock-focus-session-toggle', listener);
    fixture.detectChanges();
    const entry = fixture.nativeElement.querySelector('[data-testid="dock-v3-focus-entry"]') as HTMLButtonElement;

    expect(entry).toBeTruthy();
    expect(entry.disabled).toBe(false);
    entry.click();

    expect(listener).toHaveBeenCalledTimes(1);
    window.removeEventListener('dock-focus-session-toggle', listener);
  });

  it('lets an inactive follower request control through the ordinary Focus entry', () => {
    mockFocusLeader.isReadOnlyFollower.set(true);
    fixture.detectChanges();
    const entry = fixture.nativeElement.querySelector('[data-testid="dock-v3-focus-entry"]') as HTMLButtonElement;

    expect(entry.disabled).toBe(false);
    entry.click();
    expect(mockFocusLeader.tryTakeover).not.toHaveBeenCalled();
    expect(mockEngine.toggleFocusMode).not.toHaveBeenCalled();
    const options = mockToast.info.mock.lastCall?.[2];
    expect(options?.action.label).toBe('申请接管');
    options?.action.onClick();
    expect(mockFocusLeader.tryTakeover).toHaveBeenCalledTimes(1);
  });
  it('active read-only follower sees the explanation and takeover action', () => {
    focusMode.set(true);
    mockFocusLeader.isReadOnlyFollower.set(true);
    fixture.detectChanges();

    const scrim = fixture.nativeElement.querySelector('[data-testid="dock-v3-focus-backdrop"]') as HTMLElement;
    expect(scrim.classList.contains('active')).toBe(true);
    expect(scrim.style.pointerEvents).toBe('none');
    expect(component.canMutateDock()).toBe(false);
    const consoleStack = fixture.nativeElement.querySelector('app-dock-console-stack') as HTMLElement | null;
    expect(consoleStack).toBeTruthy();
    expect(consoleStack?.classList.contains('pointer-events-none')).toBe(true);
    expect(consoleStack?.classList.contains('pointer-events-auto')).toBe(false);
    expect(consoleStack?.hasAttribute('inert')).toBe(true);
    const banner = fixture.nativeElement.querySelector('[data-testid="dock-v3-follower-banner"]');
    const takeover = banner?.closest('header')?.querySelector('[data-testid="dock-v3-takeover-button"]') as HTMLButtonElement | null;
    expect(banner?.textContent).toContain('正在跟随另一端的 Focus');
    expect(takeover).toBeTruthy();
    takeover?.click();
    expect(mockFocusLeader.tryTakeover).toHaveBeenCalled();
  });

  it('routes only a failed write for the active Focus session to the existing queue', () => {
    focusMode.set(true);
    const host = fixture.nativeElement as HTMLElement;
    const getEntry = () => host.querySelector<HTMLButtonElement>('[data-testid="focus-sync-recovery"]');
    deadLetterQueue.set([{ action: { entityType: 'focus-session', entityId: 'other-session' } }]);
    fixture.detectChanges();
    expect(getEntry()).toBeNull();
    deadLetterQueue.set([{ action: { entityType: 'focus-session', entityId: focusSessionId()! } }]);
    fixture.detectChanges();
    const entry = getEntry();
    expect(entry?.closest('[inert]')).toBeNull();
    entry?.click();
    expect(openDashboard).toHaveBeenCalledExactlyOnceWith({ initialTab: 'queue' });
    expect(focusMode()).toBe(true);
  });

  it('keeps the mobile Focus heading and dock entry available while the status panel is closed', () => {
    uiState.isMobile.set(true);
    uiState.activeView.set('text');
    focusMode.set(true);
    focusScrimOn.set(true);
    fixture.detectChanges();

    const host = fixture.nativeElement as HTMLElement;
    expect(host.querySelector('[data-testid="dock-focus-heading"]')).toBeTruthy();
    expect(host.querySelector('[data-testid="dock-v3-mobile-drawer-trigger"]')).toBeTruthy();
    expect(host.querySelector('[data-testid="dock-v3-status-machine-container"]')?.classList).toContain('focus-status-closed');
    host.querySelector<HTMLButtonElement>('[data-testid="dock-focus-exit-trigger"]')?.click();
    fixture.detectChanges();
    expect(host.querySelector('[data-testid="dock-focus-save-and-exit"]')?.textContent).toContain('保存并退出');
  });

  it('mobile Text to Flow transition collapses the dock without leaving Focus', async () => {
    uiState.isMobile.set(true);
    uiState.activeView.set('text');
    dockExpanded.set(true);
    fixture.detectChanges();

    uiState.activeView.set('flow');
    fixture.detectChanges();
    await Promise.resolve();

    expect(mockEngine.setDockExpanded).toHaveBeenCalledWith(false, { persistPreference: false });
    expect(dockExpanded()).toBe(false);
    expect(focusMode()).toBe(false);
  });

  it('should render pending decision panel when at least one choice is present', () => {
    focusMode.set(true);
    pendingDecision.set({ reason: '候选异常', rootRemainingMinutes: 20 });
    pendingDecisionEntries.set([
      { taskId: 'C', title: 'Candidate C', lane: 'combo-select', load: 'low', expectedMinutes: 60, recommendedScore: 10 },
    ]);
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('[data-testid="dock-v3-pending-decision"]')).toBeTruthy();
    expect(fixture.nativeElement.textContent).toContain('收起推荐');

    pendingDecisionEntries.set([
      { taskId: 'C', title: 'Candidate C', lane: 'combo-select', load: 'low', expectedMinutes: 60, recommendedScore: 10 },
      { taskId: 'D', title: 'Candidate D', lane: 'backup', load: 'high', expectedMinutes: 10, recommendedScore: 5 },
    ]);
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('[data-testid="dock-v3-pending-decision"]')).toBeTruthy();
  });

  it('gate active should block pending decision cancel, candidate choice, and Escape cancel', () => {
    focusMode.set(true);
    pendingDecision.set({ reason: '候选异常', rootRemainingMinutes: 20 });
    pendingDecisionEntries.set([
      { taskId: 'C', title: 'Candidate C', lane: 'combo-select', load: 'low', expectedMinutes: 60, recommendedScore: 10 },
    ]);
    mockGateService.isActive.set(true);
    fixture.detectChanges();

    fixture.nativeElement.querySelector('[data-testid="dock-v3-pending-cancel"]')?.click();
    fixture.nativeElement.querySelector('[data-testid="dock-v3-pending-choice-0"]')?.click();
    const escapeEvent = new KeyboardEvent('keydown', { key: 'Escape' });
    component.onKeydown(escapeEvent);

    expect(mockEngine.cancelPendingDecisionAutoPromote).not.toHaveBeenCalled();
    expect(mockEngine.choosePendingDecisionCandidate).not.toHaveBeenCalled();
  });

  it('read-only follower should block pending decision cancel, candidate choice, and Escape cancel', () => {
    focusMode.set(true);
    pendingDecision.set({ reason: '候选异常', rootRemainingMinutes: 20 });
    pendingDecisionEntries.set([
      { taskId: 'C', title: 'Candidate C', lane: 'combo-select', load: 'low', expectedMinutes: 60, recommendedScore: 10 },
    ]);
    mockFocusLeader.isReadOnlyFollower.set(true);
    fixture.detectChanges();

    fixture.nativeElement.querySelector('[data-testid="dock-v3-pending-cancel"]')?.click();
    fixture.nativeElement.querySelector('[data-testid="dock-v3-pending-choice-0"]')?.click();
    const escapeEvent = new KeyboardEvent('keydown', { key: 'Escape' });
    component.onKeydown(escapeEvent);

    expect(mockEngine.cancelPendingDecisionAutoPromote).not.toHaveBeenCalled();
    expect(mockEngine.choosePendingDecisionCandidate).not.toHaveBeenCalled();
  });
  it('entering focus should delay floating HUD and backup FAB until transition service releases them', () => {
    focusMode.set(true);
    focusScrimOn.set(true);
    focusTransition.set({
      phase: 'entering',
      direction: 'enter',
      fromRect: { left: 10, top: 500, width: 120, height: 72 },
      toRect: { left: 200, top: 180, width: 320, height: 220 },
      durationMs: PARKING_CONFIG.MOTION.focus.enterMs,
      startedAt: new Date().toISOString(),
    });
    statusMachineEntries.set([
      {
        taskId: 'A',
        title: 'Focus A',
        uiStatus: 'focusing',
        label: '专注中',
        waitRemainingSeconds: null,
        waitTotalSeconds: null,
      },
    ]);
    (component.focusTransitionService as unknown as {
      floatingUiVisible: { set: (value: boolean) => void };
    }).floatingUiVisible.set(false);
    fixture.detectChanges();

    expect(fixture.nativeElement.querySelector('[data-testid="dock-v3-backup-fab"]')).toBeNull();
    expect(fixture.nativeElement.querySelector('[data-testid="dock-v3-status-machine-container"]')).toBeNull();

    (component.focusTransitionService as unknown as {
      floatingUiVisible: { set: (value: boolean) => void };
    }).floatingUiVisible.set(true);
    fixture.detectChanges();

    expect(fixture.nativeElement.querySelector('[data-testid="dock-v3-backup-fab"]')).toBeTruthy();
    expect(fixture.nativeElement.querySelector('[data-testid="dock-v3-status-machine-container"]')).toBeTruthy();
  });

  registerParkingDockHudSpecs(getHudSpecContext);

  it('scrim on should render full HUD and scrim off should collapse to minimal HUD', () => {
    focusMode.set(true);
    statusMachineEntries.set([
      {
        taskId: 'A',
        title: 'Focus A',
        uiStatus: 'focusing',
        label: '专注中',
        waitRemainingSeconds: null,
        waitTotalSeconds: null,
      },
      {
        taskId: 'B',
        title: 'Waiting B',
        uiStatus: 'suspended_waiting',
        label: '挂起等待',
        waitRemainingSeconds: 120,
        waitTotalSeconds: 300,
      },
    ]);
    focusScrimOn.set(true);
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('[data-testid="dock-v3-status-machine"]')).toBeTruthy();

    focusScrimOn.set(false);
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('[data-testid="dock-v3-status-machine-minimal"]')).toBeTruthy();
  });
});
