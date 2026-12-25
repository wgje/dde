/**
 * WorkspaceModalCoordinatorService 单元测试
 */
import { Injector, runInInjectionContext, signal } from '@angular/core';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { UI_CONFIG } from '../config';
import { WorkspaceModalCoordinatorService } from './workspace-modal-coordinator.service';
import { ToastService } from './toast.service';
import { GlobalErrorHandler } from './global-error-handler.service';
import { DynamicModalService, type ModalConfig } from './dynamic-modal.service';
import { ModalLoaderService } from '../app/core/services/modal-loader.service';
import { ProjectStateService } from './project-state.service';
import { ProjectOperationService } from './project-operation.service';
import { SyncCoordinatorService } from './sync-coordinator.service';
import { AppAuthCoordinatorService } from '../app/core/services/app-auth-coordinator.service';
import { UserSessionService } from './user-session.service';
import { Router } from '@angular/router';
import { type ConflictData } from './modal.service';
import { type ConflictResolutionPlan } from './conflict-resolution.types';
import type { Project } from '../models';

// ── Fake component for modal loading ─────────────────────────
class FakeComponent {}

// ── Mock factories ───────────────────────────────────────────

const mockToast = { error: vi.fn(), info: vi.fn(), success: vi.fn(), warning: vi.fn() };
const mockRouter = { navigateByUrl: vi.fn() };
const mockErrorHandler = { dismissRecoveryDialog: vi.fn() };

let setInputSpy = vi.fn();
const createModalRef = () => {
  let resolver: ((value?: unknown) => void) | null = null;
  const result = new Promise(resolve => {
    resolver = resolve as (value?: unknown) => void;
  });

  const ref = {
    close: vi.fn((value?: unknown) => {
      resolver?.(value);
    }),
    result,
    componentRef: { setInput: (...args: unknown[]) => setInputSpy(...args) } as never,
  };

  return ref;
};

let lastModalRef: ReturnType<typeof createModalRef> | null = null;
let lastModalConfig: ModalConfig | undefined;
const mockDynamicModal = {
  open: vi.fn((_component: typeof FakeComponent, config?: ModalConfig) => {
    lastModalConfig = config;
    lastModalRef = createModalRef();
    return lastModalRef;
  }),
  close: vi.fn(),
};

const mockModalLoader = {
  loadSettingsModal: vi.fn().mockResolvedValue(FakeComponent),
  loadDashboardModal: vi.fn().mockResolvedValue(FakeComponent),
  loadLoginModal: vi.fn().mockResolvedValue(FakeComponent),
  loadTrashModal: vi.fn().mockResolvedValue(FakeComponent),
  loadConfigHelpModal: vi.fn().mockResolvedValue(FakeComponent),
  loadNewProjectModal: vi.fn().mockResolvedValue(FakeComponent),
  loadMigrationModal: vi.fn().mockResolvedValue(FakeComponent),
  loadErrorRecoveryModal: vi.fn().mockResolvedValue(FakeComponent),
  loadConflictModal: vi.fn().mockResolvedValue(FakeComponent),
  loadStorageEscapeModal: vi.fn().mockResolvedValue(FakeComponent),
};

type BeforeProjectChange = (previousId: string | null, nextId: string | null) => void;
let activeProjectId: string | null = 'project-a';
let beforeProjectChange: BeforeProjectChange | null = null;
let sessionUserId: string | null = 'user-a';
let sessionGeneration = 1;
const mockProjectState = {
  projects: vi.fn<() => unknown[]>(() => []),
  getProjectsWithCurrentData: vi.fn<() => unknown[]>(() => []),
  activeProjectId: vi.fn(() => activeProjectId),
  registerBeforeActiveProjectChange: vi.fn((listener: BeforeProjectChange) => {
    beforeProjectChange = listener;
    return () => {
      if (beforeProjectChange === listener) beforeProjectChange = null;
    };
  }),
};

const mockUserSession = {
  currentUserId: vi.fn(() => sessionUserId),
  getCurrentSessionGeneration: vi.fn(() => sessionGeneration),
  isSessionContextCurrent: vi.fn((generation: number, userId: string | null) =>
    generation === sessionGeneration && userId === sessionUserId),
};

function switchActiveProject(nextId: string | null): void {
  if (activeProjectId === nextId) return;
  const previousId = activeProjectId;
  beforeProjectChange?.(previousId, nextId);
  activeProjectId = nextId;
}
const mockProjectOps = {
  resolveConflict: vi.fn().mockResolvedValue(undefined),
  resolveConflictWithPlan: vi.fn().mockResolvedValue(true),
};
const mockSyncCoordinator = { clearActiveConflict: vi.fn() };
const mockAuthError = signal<string | null>(null);
const mockAuthCoord = {
  sessionEmail: vi.fn(() => ''),
  authError: mockAuthError,
  isAuthLoading: vi.fn(() => false),
  resetPasswordSent: vi.fn(() => false),
  isReloginMode: { set: vi.fn() },
};

describe('WorkspaceModalCoordinatorService', () => {
  let service: WorkspaceModalCoordinatorService;
  let injector: Injector;

  beforeEach(() => {
    vi.clearAllMocks();
    mockAuthError.set(null);
    setInputSpy = vi.fn();
    lastModalConfig = undefined;
    mockProjectOps.resolveConflict.mockResolvedValue(true);
    mockProjectOps.resolveConflictWithPlan.mockResolvedValue(true);
    lastModalRef = null;
    activeProjectId = 'project-a';
    beforeProjectChange = null;
    sessionUserId = 'user-a';
    sessionGeneration = 1;

    injector = Injector.create({
      providers: [
        { provide: WorkspaceModalCoordinatorService, useClass: WorkspaceModalCoordinatorService },
        { provide: ToastService, useValue: mockToast },
        { provide: Router, useValue: mockRouter },
        { provide: GlobalErrorHandler, useValue: mockErrorHandler },
        { provide: DynamicModalService, useValue: mockDynamicModal },
        { provide: ModalLoaderService, useValue: mockModalLoader },
        { provide: ProjectStateService, useValue: mockProjectState },
        { provide: ProjectOperationService, useValue: mockProjectOps },
        { provide: SyncCoordinatorService, useValue: mockSyncCoordinator },
        { provide: AppAuthCoordinatorService, useValue: mockAuthCoord },
        { provide: UserSessionService, useValue: mockUserSession },
      ],
    });

    service = runInInjectionContext(injector, () => injector.get(WorkspaceModalCoordinatorService));
  });

  // ── Initial state ──────────────────────────────────────────

  it('should have empty modalLoading by default', () => {
    expect(service.modalLoading()).toEqual({});
  });

  it('should have null storageEscapeData by default', () => {
    expect(service.storageEscapeData()).toBeNull();
  });

  // ── isModalLoading ─────────────────────────────────────────

  it('should return false for unknown modal type', () => {
    expect(service.isModalLoading('unknown')).toBe(false);
  });

  // ── initCallbacks ──────────────────────────────────────────

  it('should store callbacks without error', () => {
    const callbacks = { signOut: vi.fn() };
    expect(() => service.initCallbacks(callbacks)).not.toThrow();
  });

  // ── openSettings ───────────────────────────────────────────

  it('should load component, open modal, and manage loading flag', async () => {
    await service.openSettings();

    expect(mockModalLoader.loadSettingsModal).toHaveBeenCalledOnce();
    expect(mockDynamicModal.open).toHaveBeenCalledOnce();
    // Loading flag should be cleared after completion
    expect(service.isModalLoading('settings')).toBe(false);
  });

  it('should provide authoritative current project data to settings', async () => {
    const staleShells = [{ id: 'project-1', tasks: [], connections: [] }];
    const currentProjects = [{
      id: 'project-1',
      tasks: [{ id: 'task-1', content: 'current content' }],
      connections: [{ id: 'connection-1', source: 'task-1', target: 'task-1' }],
    }];
    mockProjectState.getProjectsWithCurrentData.mockReturnValueOnce(currentProjects);

    await service.openSettings();

    expect(lastModalConfig?.inputs?.['projects']).toBe(currentProjects);
    expect(lastModalConfig?.inputs?.['projects']).not.toBe(staleShells);
    expect(mockProjectState.getProjectsWithCurrentData).toHaveBeenCalledOnce();
    expect(mockProjectState.projects).not.toHaveBeenCalled();
  });

  it('should pass an awaitable project import callback and retain the output fallback', async () => {
    let resolveImport!: () => void;
    const importCompletion = new Promise<void>(resolve => {
      resolveImport = resolve;
    });
    const handleImportComplete = vi.fn(() => importCompletion);
    const importedProject = { id: 'project-1' } as unknown as Project;
    service.initCallbacks({ handleImportComplete });

    await service.openSettings();

    const importProject = lastModalConfig?.inputs?.['importProject'];
    expect(importProject).toEqual(expect.any(Function));
    expect(lastModalConfig?.outputs?.['importComplete']).toEqual(expect.any(Function));
    if (typeof importProject !== 'function') return;

    const pending = (importProject as (project: Project) => Promise<void>)(importedProject);
    expect(pending).toBe(importCompletion);
    expect(handleImportComplete).toHaveBeenCalledWith(importedProject);

    resolveImport();
    await pending;
  });

  it('should reject Settings imports from a stale owner before invoking the host writer', async () => {
    const handleImportComplete = vi.fn();
    const importedProject = { id: 'project-stale' } as unknown as Project;
    service.initCallbacks({ handleImportComplete });

    await service.openSettings();

    const importProject = lastModalConfig?.inputs?.['importProject'];
    const importComplete = lastModalConfig?.outputs?.['importComplete'];
    expect(importProject).toEqual(expect.any(Function));
    expect(importComplete).toEqual(expect.any(Function));

    sessionUserId = 'user-b';
    sessionGeneration += 1;

    await expect(
      Promise.resolve().then(() => (importProject as (project: Project) => unknown)(importedProject)),
    ).rejects.toThrow('会话已切换');
    expect(() => (importComplete as (project: Project) => unknown)(importedProject))
      .toThrow('会话已切换');
    expect(handleImportComplete).not.toHaveBeenCalled();
  });

  it('should show error toast when settings load fails', async () => {
    mockModalLoader.loadSettingsModal.mockRejectedValueOnce(new Error('fail'));

    await service.openSettings();

    expect(mockToast.error).toHaveBeenCalledOnce();
    expect(service.isModalLoading('settings')).toBe(false);
  });

  // ── closeSettings ──────────────────────────────────────────

  it('should close modal and reset reloginMode', () => {
    service.closeSettings();

    expect(mockDynamicModal.close).toHaveBeenCalledOnce();
    expect(mockAuthCoord.isReloginMode.set).toHaveBeenCalledWith(false);
  });

  // ── openLoginModal ─────────────────────────────────────────

  it('should open login modal with auth inputs', async () => {
    await service.openLoginModal();

    expect(mockModalLoader.loadLoginModal).toHaveBeenCalledOnce();
    expect(mockDynamicModal.open).toHaveBeenCalledOnce();

    const openCall = mockDynamicModal.open.mock.calls[0] as unknown[];
    const config = openCall[1] as Record<string, unknown>;
    expect(config['inputs']).toHaveProperty('authError');
    expect(config['inputs']).toHaveProperty('isLoading');
    expect(config['inputs']).toHaveProperty('resetPasswordSent');
    expect(config['closeOnBackdropClick']).toBe(false);
    expect(config['closeOnEscape']).toBe(false);
    expect(config['zIndex']).toBe(UI_CONFIG.AUTH_MODAL_Z_INDEX);
  });

  it('clears stale auth error only when opening a fresh login modal', async () => {
    mockAuthError.set('用户名或密码错误');
    await service.openLoginModal();

    expect(mockAuthCoord.isReloginMode.set).not.toHaveBeenCalled();
    const openCall = mockDynamicModal.open.mock.calls[0] as unknown[];
    const config = openCall[1] as { inputs: { authError?: unknown } };
    expect(config.inputs.authError).toBeNull();

    // Only the open path clears; the raw signal stays writable afterwards.
    mockAuthError.set('该邮箱已被注册');
    expect(mockAuthError()).toBe('该邮箱已被注册');
  });
  it('should not open login modal twice while an existing login modal is active', async () => {
    await service.openLoginModal();
    await service.openLoginModal();

    expect(mockModalLoader.loadLoginModal).toHaveBeenCalledTimes(1);
    expect(mockDynamicModal.open).toHaveBeenCalledTimes(1);
    expect(mockToast.info).toHaveBeenCalledWith('登录窗口已打开', '请先完成当前登录流程');
  });

  // ── closeLoginModal ────────────────────────────────────────

  it('should close login modal ref when it exists', async () => {
    await service.openLoginModal();
    service.loginReturnUrl = '/dashboard';
    service.closeLoginModal();
    expect(lastModalRef?.close).toHaveBeenCalledOnce();
    expect(service.loginReturnUrl).toBeNull();
  });

  it('should be no-op when no login modal ref', () => {
    // Should not throw
    expect(() => service.closeLoginModal()).not.toThrow();
  });

  // ── navigateAfterLogin ─────────────────────────────────────

  it('should navigate to return URL', () => {
    service.loginReturnUrl = '/dashboard';
    service.navigateAfterLogin();

    expect(mockRouter.navigateByUrl).toHaveBeenCalledWith('/dashboard');
    expect(service.loginReturnUrl).toBeNull();
  });

  it('should skip navigation for root URL', () => {
    service.loginReturnUrl = '/';
    service.navigateAfterLogin();

    expect(mockRouter.navigateByUrl).not.toHaveBeenCalled();
  });

  it('should skip navigation when no return URL', () => {
    service.loginReturnUrl = null;
    service.navigateAfterLogin();

    expect(mockRouter.navigateByUrl).not.toHaveBeenCalled();
  });

  it('retires stale trash ownership across A -> B -> A while duplicate A stays valid', async () => {
    service.initCallbacks({});
    const ownerA = service.captureProjectUiOwner();

    switchActiveProject('project-a');
    await service.openTrashModal(ownerA);
    expect(mockDynamicModal.open).toHaveBeenCalledOnce();
    lastModalRef?.close();
    await Promise.resolve();
    vi.clearAllMocks();

    switchActiveProject('project-b');
    switchActiveProject('project-a');
    await service.openTrashModal(ownerA);

    expect(mockModalLoader.loadTrashModal).not.toHaveBeenCalled();
    expect(service.captureProjectUiOwner()).toEqual({ projectId: 'project-a', generation: 2 });
  });

  it('synchronously closes the owned trash modal before the new project becomes observable', async () => {
    service.initCallbacks({});
    const ownerA = service.captureProjectUiOwner();
    await service.openTrashModal(ownerA);
    const refA = lastModalRef;

    switchActiveProject('project-b');

    expect(refA?.close).toHaveBeenCalledOnce();
    expect(service.isModalLoading('trash')).toBe(false);
  });

  it('does not let a late A modal load open or clear the loading state owned by B', async () => {
    let resolveA!: (component: typeof FakeComponent) => void;
    let resolveB!: (component: typeof FakeComponent) => void;
    mockModalLoader.loadTrashModal
      .mockReturnValueOnce(new Promise(resolve => { resolveA = resolve; }))
      .mockReturnValueOnce(new Promise(resolve => { resolveB = resolve; }));
    service.initCallbacks({});
    const ownerA = service.captureProjectUiOwner();

    const completionA = service.openTrashModal(ownerA);
    switchActiveProject('project-b');
    const ownerB = service.captureProjectUiOwner();
    const completionB = service.openTrashModal(ownerB);

    resolveA(FakeComponent);
    await completionA;
    expect(mockDynamicModal.open).not.toHaveBeenCalled();
    expect(service.isModalLoading('trash')).toBe(true);

    resolveB(FakeComponent);
    await completionB;
    expect(mockDynamicModal.open).toHaveBeenCalledOnce();
    expect(lastModalConfig?.inputs?.['projectOwner']).toBe(ownerB);
    expect(service.isModalLoading('trash')).toBe(false);
  });

  it('clearCallbacks retires ownership and initCallbacks registers a fresh listener', async () => {
    service.initCallbacks({});
    const ownerA = service.captureProjectUiOwner();
    await service.openTrashModal(ownerA);
    const refA = lastModalRef;

    service.clearCallbacks();
    expect(refA?.close).toHaveBeenCalledOnce();
    expect(beforeProjectChange).toBeNull();

    service.initCallbacks({});
    expect(beforeProjectChange).not.toBeNull();
    await service.openTrashModal(ownerA);
    expect(mockModalLoader.loadTrashModal).toHaveBeenCalledOnce();
  });

  // ── openTrashModal ─────────────────────────────────────────

  it('should load and open trash modal', async () => {
    service.initCallbacks({});
    await service.openTrashModal(service.captureProjectUiOwner());

    expect(mockModalLoader.loadTrashModal).toHaveBeenCalledOnce();
    expect(mockDynamicModal.open).toHaveBeenCalledOnce();
    expect(service.isModalLoading('trash')).toBe(false);
  });

  it('should not reopen dashboard while it is already open', async () => {
    await service.openDashboard();
    await service.openDashboard();

    expect(mockModalLoader.loadDashboardModal).toHaveBeenCalledOnce();
    expect(mockDynamicModal.open).toHaveBeenCalledOnce();
  });

  it('should allow reopening dashboard after modal ref is externally closed', async () => {
    await service.openDashboard();
    lastModalRef?.close();
    await Promise.resolve();
    await service.openDashboard();

    expect(mockModalLoader.loadDashboardModal).toHaveBeenCalledTimes(2);
    expect(mockDynamicModal.open).toHaveBeenCalledTimes(2);
  });

  // ── resolveConflictLocal ───────────────────────────────────

  it('keeps the open sync center interactive when a background conflict arrives', async () => {
    await service.openDashboard({ initialTab: 'queue' });
    const conflict = { projectId: 'p-1' } as ConflictData;
    service.setPendingConflict(conflict);

    await service.openConflictModal(conflict);

    expect(mockModalLoader.loadConflictModal).not.toHaveBeenCalled();
    expect(mockDynamicModal.open).toHaveBeenCalledOnce();
    expect(mockSyncCoordinator.clearActiveConflict).not.toHaveBeenCalled();
  });

  it('does not stack a conflict modal when the sync center opens during its lazy load', async () => {
    let resolveLoad!: (component: Awaited<ReturnType<ModalLoaderService['loadConflictModal']>>) => void;
    mockModalLoader.loadConflictModal.mockImplementationOnce(() => new Promise(resolve => {
      resolveLoad = resolve;
    }));
    const conflict = { projectId: 'p-1' } as ConflictData;
    const opening = service.openConflictModal(conflict);
    await service.openConflictModal(conflict);
    await service.openDashboard({ initialTab: 'queue' });
    resolveLoad(await mockModalLoader.loadDashboardModal());
    await opening;

    expect(mockModalLoader.loadConflictModal).toHaveBeenCalledOnce();
    expect(mockDynamicModal.open).toHaveBeenCalledOnce();
    expect(mockSyncCoordinator.clearActiveConflict).not.toHaveBeenCalled();
  });
  it('should resolve conflict and close modal', async () => {
    await service.openConflictModal({ projectId: 'p-1' } as ConflictData);

    await service.resolveConflictLocal();

      expect(mockProjectOps.resolveConflict).toHaveBeenCalledWith('p-1', 'local', { backgroundPersist: false });
    expect(lastModalRef?.close).toHaveBeenCalledWith({ choice: 'local' });
    expect(setInputSpy).toHaveBeenCalledWith('isResolving', true);
    expect(setInputSpy).toHaveBeenCalledWith('activeResolution', 'local');
    expect(mockToast.success).toHaveBeenCalledWith('冲突已处理', '结果已确认并归档');
  });

  it('routes an unfinished choice to the persistent conflict center instead of offering misleading replacement buttons', async () => {
    await service.openConflictModal({ projectId: 'p-1' } as ConflictData);
    const originalRef = lastModalRef;
    mockProjectOps.resolveConflict.mockResolvedValueOnce(false);
    const dashboard = vi.spyOn(service, 'openDashboard').mockResolvedValue(undefined);
    await service.resolveConflictLocal();
    expect(originalRef?.close).toHaveBeenCalledWith({ choice: 'pending' });
    expect(dashboard).toHaveBeenCalledWith({ initialTab: 'conflicts' });
    expect(mockSyncCoordinator.clearActiveConflict).not.toHaveBeenCalled();
    expect(mockToast.success).not.toHaveBeenCalled();
  });

  it('should apply conflict resolution plan and close modal', async () => {
    await service.openConflictModal({ projectId: 'p-1' } as ConflictData);

    await service.applyConflictResolutionPlan({
      taskChoices: { 'task-1': 'remote' },
      appliedBy: 'mixed',
    });

    expect(mockProjectOps.resolveConflictWithPlan).toHaveBeenCalledWith('p-1', {
      taskChoices: { 'task-1': 'remote' },
      appliedBy: 'mixed',
      }, { backgroundPersist: false });
    expect(lastModalRef?.close).toHaveBeenCalledWith({ choice: 'merge' });
    expect(setInputSpy).toHaveBeenCalledWith('activeResolution', 'plan');
    expect(mockToast.success).toHaveBeenCalledWith('冲突已处理', '结果已确认并归档');
  });

  it('should pass remote snapshot freshness into the conflict modal input', async () => {
    await service.openConflictModal({
      projectId: 'p-fresh',
      localProject: { id: 'p-fresh', name: 'Local', description: '', createdDate: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', tasks: [], connections: [] },
      remoteProject: { id: 'p-fresh', name: 'Remote', description: '', createdDate: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', tasks: [], connections: [] },
      remoteSnapshotFresh: true,
    });

    const openCall = mockDynamicModal.open.mock.calls[0] as unknown[];
    const config = openCall[1] as { inputs: { conflictData: ConflictData } };
    expect(config.inputs.conflictData.remoteSnapshotFresh).toBe(true);
  });

  it('should wire conflict modal applyPlan output to the plan resolver', async () => {
    await service.openConflictModal({ projectId: 'p-1' } as ConflictData);

    const openCall = mockDynamicModal.open.mock.calls[0] as unknown[];
    const config = openCall[1] as {
      outputs: {
        applyPlan: (plan: ConflictResolutionPlan) => Promise<void>;
      };
    };

    await config.outputs.applyPlan({
      taskChoices: { 'task-1': 'local' },
      appliedBy: 'mixed',
    });

    expect(mockProjectOps.resolveConflictWithPlan).toHaveBeenCalledWith('p-1', {
      taskChoices: { 'task-1': 'local' },
      appliedBy: 'mixed',
      }, { backgroundPersist: false });
    expect(lastModalRef?.close).toHaveBeenCalledWith({ choice: 'merge' });
  });

  it('routes an unfinished plan to the persistent conflict center without clearing evidence', async () => {
    await service.openConflictModal({ projectId: 'p-1' } as ConflictData);
    mockProjectOps.resolveConflictWithPlan.mockResolvedValueOnce(false);
    const originalRef = lastModalRef;
    const dashboard = vi.spyOn(service, 'openDashboard').mockResolvedValue(undefined);

    const openCall = mockDynamicModal.open.mock.calls[0] as unknown[];
    const config = openCall[1] as {
      outputs: {
        applyPlan: (plan: ConflictResolutionPlan) => Promise<void>;
      };
    };

    await config.outputs.applyPlan({
      taskChoices: { 'task-1': 'remote' },
      appliedBy: 'user',
    });

    expect(mockProjectOps.resolveConflictWithPlan).toHaveBeenCalledWith('p-1', {
      taskChoices: { 'task-1': 'remote' },
      appliedBy: 'user',
    }, { backgroundPersist: false });
    expect(originalRef?.close).toHaveBeenCalledWith({ choice: 'pending' });
    expect(dashboard).toHaveBeenCalledWith({ initialTab: 'conflicts' });
    expect(mockSyncCoordinator.clearActiveConflict).not.toHaveBeenCalled();
    expect(mockToast.success).not.toHaveBeenCalled();
    expect(mockToast.warning).toHaveBeenCalledWith(
      '冲突仍待处理', '云端尚未确认解决结果；本地冲突和操作证据已保留。',
    );
    expect(originalRef?.close).toHaveBeenCalledOnce();
  });

  // ── cancelConflictResolution ───────────────────────────────

  it('should close modal and show info toast', async () => {
    await service.openConflictModal({ projectId: 'p-1' } as ConflictData);

    service.cancelConflictResolution();

    expect(lastModalRef?.close).toHaveBeenCalledWith({ choice: 'cancel' });
    expect(mockSyncCoordinator.clearActiveConflict).toHaveBeenCalled();
    expect(mockToast.info).toHaveBeenCalled();
  });

  it('should refuse resolving when conflict data is missing', async () => {
    await service.resolveConflictLocal();

    expect(mockProjectOps.resolveConflict).not.toHaveBeenCalled();
    expect(mockToast.error).toHaveBeenCalledWith('冲突数据已失效', '请稍后重试，或等待下次同步重新触发');
  });

  it('should not open conflict modal twice', async () => {
    await service.openConflictModal({ projectId: 'p-1' } as ConflictData);
    await service.openConflictModal({ projectId: 'p-1' } as ConflictData);

    expect(mockDynamicModal.open).toHaveBeenCalledTimes(1);
    expect(mockToast.info).toHaveBeenCalledWith('冲突窗口已打开', '请先在当前窗口完成处理');
  });

  it('should update conflict modal inputs when pending conflict changes', async () => {
    await service.openConflictModal({ projectId: 'p-1' } as ConflictData);

    service.setPendingConflict({ projectId: 'p-2' } as ConflictData);

    expect(setInputSpy).toHaveBeenCalledWith('conflictData', { projectId: 'p-2' });
  });

  // ── openDashboard initialTab & openConflictCenterFromDashboard ─────────

  it('openDashboard 应通过 inputs 透传 initialTab 给 DashboardModalComponent', async () => {
    await service.openDashboard({ initialTab: 'conflicts' });

    expect(mockDynamicModal.open).toHaveBeenCalledOnce();
    const openCall = mockDynamicModal.open.mock.calls[0] as unknown[];
    if (openCall.length < 2) {
      throw new Error('Expected dashboard modal to be opened');
    }
    const config = openCall[1] as { inputs?: Record<string, unknown> };
    expect(config.inputs).toEqual({ initialTab: 'conflicts' });
  });

  it('openConflictCenterFromDashboard 应切换已打开仪表盘的 Tab 而不是关闭它', async () => {
    const setActiveTabSpy = vi.fn();
    // 在打开仪表盘前替换 modalRef 的 componentRef.instance，模拟 DashboardModalComponent.setActiveTab。
    mockDynamicModal.open.mockImplementationOnce(() => {
      const ref = createModalRef();
      (ref as unknown as { componentRef: { instance: unknown; setInput: unknown } }).componentRef = {
        instance: { setActiveTab: setActiveTabSpy },
        setInput: (...args: unknown[]) => setInputSpy(...args),
      };
      lastModalRef = ref;
      return ref;
    });
    await service.openDashboard();

    service.openConflictCenterFromDashboard();

    expect(setActiveTabSpy).toHaveBeenCalledWith('conflicts');
    expect(lastModalRef?.close).not.toHaveBeenCalled();
    // 不再误导用户：原"请从项目列表中选择..."toast 应不再触发
    expect(mockToast.info).not.toHaveBeenCalledWith('冲突解决中心', expect.stringContaining('请从项目列表中选择'));
  });
});
