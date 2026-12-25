/**
 * WorkspaceModalCoordinatorService
 *
 * Extracted from WorkspaceShellComponent to centralise all imperative
 * modal-open / close / conflict-resolution logic into a standalone,
 * root-provided service.
 *
 * The component keeps thin public delegation methods so that template
 * bindings continue to work unchanged.
 */
import { Injectable, inject, signal } from '@angular/core';
import { UI_CONFIG } from '../config';
import { Router } from '@angular/router';
import { ToastService } from './toast.service';
import { GlobalErrorHandler } from './global-error-handler.service';
import { type ConflictData } from './modal.service';
import { DynamicModalService, type ModalRef } from './dynamic-modal.service';
/* eslint-disable no-restricted-imports */
import { ModalLoaderService } from '../app/core/services/modal-loader.service';
import { ProjectStateService } from './project-state.service';
import { ProjectOperationService } from './project-operation.service';
import { SyncCoordinatorService } from './sync-coordinator.service';
import { AppAuthCoordinatorService } from '../app/core/services/app-auth-coordinator.service';
import { UserSessionService } from './user-session.service';
import { type ConflictResolutionPlan } from './conflict-resolution.types';
/* eslint-enable no-restricted-imports */
import type { StorageEscapeData } from '../app/shared/modals';
import { ThemeType, Project } from '../models';
import type { ProjectUiOwner } from './task-operation-trash-adapter.controller';

type ConflictResolutionAction = 'local' | 'remote' | 'merge' | 'plan';

interface SettingsImportOwnerContext {
  readonly sessionGeneration: number;
  readonly userId: string | null;
}

const SETTINGS_IMPORT_STALE_SESSION_ERROR = '会话已切换，导入已取消';

@Injectable({ providedIn: 'root' })
export class WorkspaceModalCoordinatorService {
  private readonly toast = inject(ToastService);
  private readonly router = inject(Router);
  private readonly errorHandler = inject(GlobalErrorHandler);
  private readonly dynamicModal = inject(DynamicModalService);
  private readonly modalLoader = inject(ModalLoaderService);
  private readonly projectState = inject(ProjectStateService);
  private readonly projectOps = inject(ProjectOperationService);
  private readonly syncCoordinator = inject(SyncCoordinatorService);
  private readonly authCoord = inject(AppAuthCoordinatorService);
  private readonly userSession = inject(UserSessionService);

  // ── State ───────────────────────────────────────────────────────────

  /** Per-modal-type loading flag (provides per-button spinner feedback) */
  readonly modalLoading = signal<Record<string, boolean>>({});

  /** Storage-escape payload for the storage-escape modal */
  readonly storageEscapeData = signal<StorageEscapeData | null>(null);
  readonly showStorageEscapeModal = signal(false);

  /** Login modal ref (needed to update inputs after auth attempts) */
  private _loginModalRef: ModalRef | null = null;
  /** Return URL saved before ModalService state is cleared */
  private _loginReturnUrl: string | null = null;

  /** Pending conflict data kept while the conflict modal is open */
  private _pendingConflict: ConflictData | null = null;
  // M-14: 防止并发冲突解决操作
  private _isResolvingConflict = false;
  /** Dashboard modal ref */
  private _dashboardModalRef: ModalRef | null = null;
  /** Conflict modal ref */
  private _conflictModalRef: ModalRef | null = null;
  private _trashModalRef: ModalRef | null = null;
  private _trashOperationToken: symbol | null = null;
  private _projectOwnerGeneration = 0;
  private _ownedProjectId = this.projectState.activeProjectId();
  private unregisterProjectChange: (() => void) | null = null;

  // ── Callbacks ──────────────────────────────────────────────────────
  // These are set by the component via `initCallbacks` so the service
  // can call back into component-level methods that are not injectable
  // (e.g. signOut, handleImportComplete, confirmCreateProject, etc.).

  private _callbacks: ModalCallbacks = {};

  /** One-time initialisation called by the host component */
  initCallbacks(callbacks: ModalCallbacks): void {
    this._callbacks = callbacks;
    this.unregisterProjectChange ??= this.projectState.registerBeforeActiveProjectChange(
      (_previousId, nextId) => {
        this._projectOwnerGeneration += 1;
        this._ownedProjectId = nextId;
        this.retireTrashModal();
      },
    );
  }

  /** 清除回调引用，避免宿主组件销毁后持有过期引用 */
  clearCallbacks(): void {
    this._callbacks = {};
    this.unregisterProjectChange?.();
    this.unregisterProjectChange = null;
    this._projectOwnerGeneration += 1;
    this._ownedProjectId = this.projectState.activeProjectId();
    this.retireTrashModal();
  }

  // ── Helpers ────────────────────────────────────────────────────────

  /** 预加载常用模态框组件（委托 ModalLoaderService） */
  preloadCommonModals(): void {
    this.modalLoader.preloadCommonModals();
  }

  isModalLoading(type: string): boolean {
    return this.modalLoading()[type] ?? false;
  }

  private setModalLoading(type: string, loading: boolean): void {
    this.modalLoading.update(state => ({ ...state, [type]: loading }));
  }

  // ── Login modal ref accessors (used by handleLogin/Signup/Reset) ──

  get loginModalRef(): ModalRef | null {
    return this._loginModalRef;
  }

  get loginReturnUrl(): string | null {
    return this._loginReturnUrl;
  }

  set loginReturnUrl(url: string | null) {
    this._loginReturnUrl = url;
  }

  // ── Settings ───────────────────────────────────────────────────────

  async openSettings(): Promise<void> {
    if (this.isModalLoading('settings')) return;
    this.setModalLoading('settings', true);
    try {
      const importOwner = this.captureSettingsImportOwner();
      const component = await this.modalLoader.loadSettingsModal();
      this.dynamicModal.open(component, {
        inputs: {
          sessionEmail: this.authCoord.sessionEmail(),
          projects: this.projectState.getProjectsWithCurrentData(),
          importProject: (project: Project) => this.forwardSettingsImport(importOwner, project),
        },
        outputs: {
          close: () => this.closeSettings(),
          signOut: () => this._callbacks.signOut?.(),
          themeChange: (theme: unknown) => this._callbacks.updateTheme?.(theme as ThemeType),
          openDashboard: () => this.openDashboardFromSettings(),
          importComplete: (project: unknown) => this.forwardSettingsImport(importOwner, project as Project)
        }
      });
    } catch {
      this.toast.error('设置面板加载失败', '请检查网络连接后重试');
    } finally {
      this.setModalLoading('settings', false);
    }
  }

  private captureSettingsImportOwner(): SettingsImportOwnerContext {
    return Object.freeze({
      sessionGeneration: this.userSession.getCurrentSessionGeneration(),
      userId: this.userSession.currentUserId(),
    });
  }

  private forwardSettingsImport(
    owner: SettingsImportOwnerContext,
    project: Project,
  ): Promise<void> | void {
    if (!this.userSession.isSessionContextCurrent(owner.sessionGeneration, owner.userId)) {
      throw new Error(SETTINGS_IMPORT_STALE_SESSION_ERROR);
    }
    return this._callbacks.handleImportComplete?.(project);
  }

  closeSettings(): void {
    this.dynamicModal.close();
    this.authCoord.isReloginMode.set(false);
  }

  // ── Dashboard ──────────────────────────────────────────────────────

  async openDashboardFromSettings(): Promise<void> {
    this.dynamicModal.close(); // close settings first
    await this.openDashboard();
  }

  async openDashboard(options?: { initialTab?: 'status' | 'conflicts' | 'queue' }): Promise<void> {
    if (this.isModalLoading('dashboard') || this._dashboardModalRef) {
      // 仪表盘已开：若调用方指定了 initialTab，直接切换现有实例的 Tab，避免一无所获。
      if (options?.initialTab && this._dashboardModalRef) {
        this.applyDashboardInitialTab(this._dashboardModalRef, options.initialTab);
      }
      return;
    }
    this.setModalLoading('dashboard', true);
    try {
      const component = await this.modalLoader.loadDashboardModal();
      const modalRef = this.dynamicModal.open(component, {
        inputs: options?.initialTab ? { initialTab: options.initialTab } : undefined,
        outputs: {
          close: () => {
            this._dashboardModalRef = null;
            this.dynamicModal.close();
          },
          openConflictCenter: () => this.openConflictCenterFromDashboard()
        }
      });
      this._dashboardModalRef = modalRef;
      void modalRef.result.finally(() => {
        if (this._dashboardModalRef === modalRef) {
          this._dashboardModalRef = null;
        }
      });
    } catch {
      this.toast.error('仪表盘加载失败', '请检查网络连接后重试');
    } finally {
      this.setModalLoading('dashboard', false);
    }
  }

  /**
   * 切换已打开仪表盘的 activeTab。
   * 2026-05-15 修复：原 `openConflictCenterFromDashboard` 直接 close + toast 误导用户；
   * 改为通过 componentRef 调用组件公开的 `setActiveTab` 方法（不存在时回退 setInput）。
   */
  private applyDashboardInitialTab(modalRef: ModalRef, tab: 'status' | 'conflicts' | 'queue'): void {
    const componentRef = modalRef.componentRef as { instance?: unknown; setInput?: (key: string, value: unknown) => void } | null;
    const instance = componentRef?.instance as { setActiveTab?: (tab: string) => void } | null;
    if (instance && typeof instance.setActiveTab === 'function') {
      instance.setActiveTab(tab);
      return;
    }
    componentRef?.setInput?.('initialTab', tab);
  }

  openConflictCenterFromDashboard(): void {
    // 2026-05-15 根因修复：原实现 `dynamicModal.close()` + toast 把用户刚打开的仪表盘
    // 关掉，反而让用户更找不到入口。改为在仪表盘内部直接切到 conflicts Tab。
    if (this._dashboardModalRef) {
      this.applyDashboardInitialTab(this._dashboardModalRef, 'conflicts');
    }
  }

  // ── Login ──────────────────────────────────────────────────────────

  async openLoginModal(): Promise<void> {
    if (this._loginModalRef) {
      this.toast.info('登录窗口已打开', '请先完成当前登录流程');
      return;
    }

    if (this.isModalLoading('login')) return;
    this.setModalLoading('login', true);
    try {
      const component = await this.modalLoader.loadLoginModal();
      // Clear only the stale error: an ordinary login must not flip relogin mode
      // (shouldShowSettingsAuthForm) or touch the settings password/email state.
      this.authCoord.authError.set(null);
      this._loginModalRef = this.dynamicModal.open(component, {
        inputs: {
          authError: this.authCoord.authError(),
          isLoading: this.authCoord.isAuthLoading(),
          resetPasswordSent: this.authCoord.resetPasswordSent()
        },
        outputs: {
          close: () => {
            this._loginModalRef = null;
            this._loginReturnUrl = null;
          },
          login: (data: unknown) => this._callbacks.handleLoginFromModal?.(data as { email: string; password: string }),
          signup: (data: unknown) => this._callbacks.handleSignupFromModal?.(data as { email: string; password: string; confirmPassword: string }),
          resetPassword: (email: unknown) => this._callbacks.handleResetPasswordFromModal?.(email as string),
          localMode: () => this._callbacks.handleLocalModeFromModal?.()
        },
        zIndex: UI_CONFIG.AUTH_MODAL_Z_INDEX,
        closeOnBackdropClick: false,
        closeOnEscape: false
      });
    } catch {
      this.toast.error('登录组件加载失败', '请检查网络连接后重试');
    } finally {
      this.setModalLoading('login', false);
    }
  }

  closeLoginModal(): void {
    if (this._loginModalRef) {
      this._loginModalRef.close();
      this._loginModalRef = null;
    }
    this._loginReturnUrl = null;
  }

  navigateAfterLogin(): void {
    const returnUrl = this._loginReturnUrl;
    this._loginReturnUrl = null;
    if (returnUrl && returnUrl !== '/') {
      void this.router.navigateByUrl(returnUrl);
    }
  }

  // ── Trash ──────────────────────────────────────────────────────────

  captureProjectUiOwner(): ProjectUiOwner | null {
    const projectId = this.projectState.activeProjectId();
    if (projectId !== this._ownedProjectId) {
      this._projectOwnerGeneration += 1;
      this._ownedProjectId = projectId;
      this.retireTrashModal();
    }
    return projectId
      ? Object.freeze({ projectId, generation: this._projectOwnerGeneration })
      : null;
  }

  async openTrashModal(owner: ProjectUiOwner | null = this.captureProjectUiOwner()): Promise<void> {
    if (!owner || !this.canPublishProjectUi(owner)) return;
    if (this.isModalLoading('trash') || this._trashModalRef) return;
    const token = Symbol('trash-modal-operation');
    this._trashOperationToken = token;
    this.setModalLoading('trash', true);
    try {
      const component = await this.modalLoader.loadTrashModal();
      if (!this.canPublishProjectUi(owner) || this._trashOperationToken !== token) return;
      const modalRef = this.dynamicModal.open(component, {
        inputs: {
          show: true,
          projectOwner: owner,
          canPublishUi: () => this.canPublishProjectUi(owner),
        },
        outputs: {
          close: () => {
            if (this._trashOperationToken !== token) return;
            modalRef.close();
          },
        },
      });
      this._trashModalRef = modalRef;
      void modalRef.result.finally(() => {
        if (this._trashOperationToken !== token || this._trashModalRef !== modalRef) return;
        this._trashModalRef = null;
        this._trashOperationToken = null;
      });
    } catch {
      if (this.canPublishProjectUi(owner) && this._trashOperationToken === token) {
        this.toast.error('回收站加载失败', '请检查网络连接后重试');
      }
    } finally {
      if (this._trashOperationToken === token) this.setModalLoading('trash', false);
    }
  }

  private canPublishProjectUi(owner: ProjectUiOwner): boolean {
    return this._ownedProjectId === owner.projectId
      && this._projectOwnerGeneration === owner.generation
      && this.projectState.activeProjectId() === owner.projectId;
  }

  private retireTrashModal(): void {
    this._trashOperationToken = null;
    const modalRef = this._trashModalRef;
    this._trashModalRef = null;
    modalRef?.close();
    this.setModalLoading('trash', false);
  }

  // ── Config help ────────────────────────────────────────────────────

  async openConfigHelpModal(): Promise<void> {
    if (this.isModalLoading('configHelp')) return;
    this.setModalLoading('configHelp', true);
    try {
      const component = await this.modalLoader.loadConfigHelpModal();
      this.dynamicModal.open(component, {
        outputs: {
          close: () => this.dynamicModal.close()
        }
      });
    } catch {
      this.toast.error('配置帮助加载失败', '请检查网络连接后重试');
    } finally {
      this.setModalLoading('configHelp', false);
    }
  }

  // ── New project ────────────────────────────────────────────────────

  async openNewProjectModal(): Promise<void> {
    if (this.isModalLoading('newProject')) return;
    this.setModalLoading('newProject', true);
    try {
      const component = await this.modalLoader.loadNewProjectModal();
      this.dynamicModal.open(component, {
        outputs: {
          close: () => this.dynamicModal.close(),
          confirm: (data: unknown) => {
            const { name, description } = data as { name: string; description: string };
            this.dynamicModal.close();
            this._callbacks.confirmCreateProject?.(name, description);
          }
        }
      });
    } catch {
      this.toast.error('新建项目组件加载失败', '请检查网络连接后重试');
    } finally {
      this.setModalLoading('newProject', false);
    }
  }

  // ── Migration ──────────────────────────────────────────────────────

  async openMigrationModal(): Promise<void> {
    if (this.isModalLoading('migration')) return;
    this.setModalLoading('migration', true);
    try {
      const component = await this.modalLoader.loadMigrationModal();
      this.dynamicModal.open(component, {
        outputs: {
          close: () => { this.dynamicModal.close(); this._callbacks.closeMigrationModal?.(); },
          migrated: () => { this.dynamicModal.close(); this._callbacks.handleMigrationComplete?.(); }
        },
        closeOnBackdropClick: false,
        closeOnEscape: false
      });
    } catch {
      this.toast.error('迁移组件加载失败', '请检查网络连接后重试');
    } finally {
      this.setModalLoading('migration', false);
    }
  }

  // ── Error recovery ─────────────────────────────────────────────────

  async openErrorRecoveryModal(error: {
    title: string;
    message: string;
    details?: string;
    options: unknown[];
    defaultOptionId?: string;
    autoSelectIn?: number | null;
    resolve: (result: { optionId: string }) => void;
  }): Promise<void> {
    try {
      const component = await this.modalLoader.loadErrorRecoveryModal();
      this.dynamicModal.open(component, {
        inputs: {
          title: error.title,
          message: error.message,
          details: error.details,
          options: error.options,
          defaultOptionId: error.defaultOptionId,
          autoSelectIn: error.autoSelectIn ?? null
        },
        outputs: {
          select: (event: unknown) => {
            error.resolve(event as { optionId: string });
            this.dynamicModal.close();
          },
          close: () => {
            this.errorHandler.dismissRecoveryDialog();
            this.dynamicModal.close();
          }
        },
        closeOnBackdropClick: false,
        closeOnEscape: false
      });
    } catch {
      this.toast.error('错误恢复组件加载失败', '请刷新页面重试');
      this.errorHandler.dismissRecoveryDialog();
    }
  }

  // ── Storage escape ─────────────────────────────────────────────────

  async openStorageEscapeModalImperative(): Promise<void> {
    const data = this.storageEscapeData();
    if (!data) return;
    try {
      const component = await this.modalLoader.loadStorageEscapeModal();
      this.dynamicModal.open(component, {
        inputs: {
          show: true,
          data: data
        },
        outputs: {
          close: () => {
            this.closeStorageEscapeModal();
            this.dynamicModal.close();
          }
        },
        closeOnBackdropClick: false,
        closeOnEscape: false
      });
    } catch {
      this.toast.error('存储逃生组件加载失败', '请刷新页面重试');
    }
  }

  closeStorageEscapeModal(): void {
    this.showStorageEscapeModal.set(false);
  }

  // ── Conflict ───────────────────────────────────────────────────────

  private isDashboardActiveOrLoading(): boolean {
    return this._dashboardModalRef !== null || this.isModalLoading('dashboard');
  }

  async openConflictModal(data: ConflictData): Promise<void> {
    // The sync center already owns conflict review and can show the stored evidence.
    if (this.isDashboardActiveOrLoading() || this.isModalLoading('conflict')) return;
    if (this._conflictModalRef) {
      this.toast.info('冲突窗口已打开', '请先在当前窗口完成处理');
      return;
    }

    this._pendingConflict = data;
    this.setModalLoading('conflict', true);
    try {
      const component = await this.modalLoader.loadConflictModal();
      // A user may open the sync center while the conflict component is loading.
      if (this.isDashboardActiveOrLoading()) return;
      const modalRef = this.dynamicModal.open(component, {
        inputs: {
          conflictData: this._pendingConflict,
          isResolving: false,
          activeResolution: null,
        },
        outputs: {
          resolveLocal: () => this.resolveConflictLocal(),
          resolveRemote: () => this.resolveConflictRemote(),
          resolveMerge: () => this.resolveConflictMerge(),
          applyPlan: (plan: unknown) => this.applyConflictResolutionPlan(plan as ConflictResolutionPlan),
          cancel: () => this.cancelConflictResolution()
        },
        closeOnBackdropClick: false,
        closeOnEscape: false
      });
      this._conflictModalRef = modalRef;

      void modalRef.result.then((result: unknown) => {
        if (this._conflictModalRef !== modalRef) {
          return;
        }

        const choice = (result as { choice?: string } | undefined)?.choice;
        if (!choice || choice === 'cancel') {
          this._pendingConflict = null;
          this.syncCoordinator.clearActiveConflict();
        }
      }).finally(() => {
        if (this._conflictModalRef === modalRef) {
          this._conflictModalRef = null;
        }
        this._isResolvingConflict = false;
      });
    } catch {
      if (!this.isDashboardActiveOrLoading()) {
        this.toast.error('冲突解决组件加载失败', '请刷新页面重试');
      }
    } finally {
      this.setModalLoading('conflict', false);
    }
  }

  setPendingConflict(data: ConflictData): void {
    this._pendingConflict = data;
    this._conflictModalRef?.componentRef.setInput('conflictData', data);
  }

  private setConflictModalResolutionState(
    isResolving: boolean,
    activeResolution: ConflictResolutionAction | null,
  ): void {
    this._conflictModalRef?.componentRef.setInput('isResolving', isResolving);
    this._conflictModalRef?.componentRef.setInput('activeResolution', activeResolution);
  }

  private notifyConflictResolutionSuccess(_action: ConflictResolutionAction): void {
    // A stored decision may have been resumed instead of the newly clicked choice.
    this.toast.success('冲突已处理', '结果已确认并归档');
  }

  private async showPendingConflictCenter(): Promise<void> {
    // "pending" is not cancellation: keep active/stored evidence and move to
    // the persistent page, which distinguishes fresh choices from recovery.
    const modal = this._conflictModalRef;
    this._conflictModalRef = null;
    this._pendingConflict = null;
    modal?.close({ choice: 'pending' });
    await this.openDashboard({ initialTab: 'conflicts' });
  }

  private async resolveConflictWith(strategy: 'local' | 'remote' | 'merge'): Promise<void> {
    if (this._isResolvingConflict) return;
    if (!this._pendingConflict) {
      this.toast.error('冲突数据已失效', '请稍后重试，或等待下次同步重新触发');
      return;
    }
    this._isResolvingConflict = true;
    this.setConflictModalResolutionState(true, strategy);
    try {
      const data = this._pendingConflict;
      const resolved = await this.projectOps.resolveConflict(data.projectId, strategy, { backgroundPersist: false });
      if (!resolved) {
        this.toast.warning('冲突仍待处理', '云端尚未确认解决结果；本地冲突和操作证据已保留。');
        await this.showPendingConflictCenter();
        return;
      }
      this._conflictModalRef?.close({ choice: strategy });
      this._pendingConflict = null;
      this._conflictModalRef = null;
      this.notifyConflictResolutionSuccess(strategy);
    } catch {
      this.toast.error('冲突解决失败', '请稍后重试');
    } finally {
      this.setConflictModalResolutionState(false, null);
      this._isResolvingConflict = false;
    }
  }

  async resolveConflictLocal(): Promise<void> {
    return this.resolveConflictWith('local');
  }

  async resolveConflictRemote(): Promise<void> {
    return this.resolveConflictWith('remote');
  }

  async resolveConflictMerge(): Promise<void> {
    return this.resolveConflictWith('merge');
  }

  async applyConflictResolutionPlan(plan: ConflictResolutionPlan): Promise<void> {
    if (this._isResolvingConflict) return;
    if (!this._pendingConflict) {
      this.toast.error('冲突数据已失效', '请稍后重试，或等待下次同步重新触发');
      return;
    }
    this._isResolvingConflict = true;
    this.setConflictModalResolutionState(true, 'plan');
    try {
      const data = this._pendingConflict;
      const resolved = await this.projectOps.resolveConflictWithPlan(data.projectId, plan, { backgroundPersist: false });
      if (!resolved) {
        this.toast.warning('冲突仍待处理', '云端尚未确认解决结果；本地冲突和操作证据已保留。');
        await this.showPendingConflictCenter();
        return;
      }
      this._conflictModalRef?.close({ choice: 'merge' });
      this._pendingConflict = null;
      this._conflictModalRef = null;
      this.notifyConflictResolutionSuccess('plan');
    } catch {
      this.toast.error('冲突解决失败', '请稍后重试');
    } finally {
      this.setConflictModalResolutionState(false, null);
      this._isResolvingConflict = false;
    }
  }

  cancelConflictResolution(): void {
    if (this._isResolvingConflict) {
      return;
    }
    this._conflictModalRef?.close({ choice: 'cancel' });
    this._pendingConflict = null;
    this._conflictModalRef = null;
    this.syncCoordinator.clearActiveConflict();
    this.toast.info('冲突待解决，下次同步时会再次提示');
  }
}

// ── Callback shape ──────────────────────────────────────────────────

/**
 * Callbacks the host component passes into the service so the modal
 * methods can invoke component-level behaviour without creating a
 * circular dependency.
 */
export interface ModalCallbacks {
  signOut?: () => void;
  updateTheme?: (theme: ThemeType) => void;
  handleImportComplete?: (project: Project) => Promise<void> | void;
  handleLoginFromModal?: (data: { email: string; password: string }) => void;
  handleSignupFromModal?: (data: { email: string; password: string; confirmPassword: string }) => void;
  handleResetPasswordFromModal?: (email: string) => void;
  handleLocalModeFromModal?: () => void;
  confirmCreateProject?: (name: string, description: string) => void;
  handleMigrationComplete?: () => void;
  closeMigrationModal?: () => void;
}
