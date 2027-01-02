import { Injectable, computed, signal, type Type } from '@angular/core';
import { createWorkspaceSidebarChromeSignals } from '../core/shell/workspace-shell-chrome.helpers';
import type { DockFocusChromePhase } from '../../utils/dock-focus-phase';
import type { WorkspaceShellTemplateSurface } from '../core/shell/workspace-shell-template-surface.factory';

interface SidebarPreviewProject {
  id: string;
  name: string;
  createdDate: string;
  description: string;
}

/** Only signals and in-memory callbacks; never creates a workspace or service session. */
@Injectable()
export class DemoSidebarPreviewMemory {
  readonly result = signal('');
  readonly browserFullscreen = {
    mode: signal<'windowed' | 'fullscreen' | null>(null),
    busy: signal(false),
    toggle: () => this.browserFullscreen.mode.update(mode => mode === 'windowed' ? 'fullscreen' : 'windowed'),
    reset: (state: string) => this.browserFullscreen.mode.set(
      state === 'browser-mobile' ? 'windowed' : state === 'fullscreen-mobile' ? 'fullscreen' : null,
    ),
  };
  readonly mountSyncStatus = signal(false);
  readonly isMobile = signal(false);
  readonly isSidebarOpen = signal(true);
  readonly sidebarWidth = signal(280);
  readonly sharedFocusPhase = signal<DockFocusChromePhase>('idle');
  readonly isReadOnlyFollower = signal(false);
  readonly focusChrome = createWorkspaceSidebarChromeSignals({
    phase: computed(() => this.isReadOnlyFollower() ? 'idle' : this.sharedFocusPhase()),
    isMobile: this.isMobile, sidebarOpen: this.isSidebarOpen, sidebarWidth: this.sidebarWidth,
  });
  readonly projects = signal<SidebarPreviewProject[]>([]);
  readonly activeProjectId = signal<string | null>(null);
  readonly unifiedSearchQuery = signal('');
  readonly expandedProjectId = signal<string | null>(null);
  readonly renamingProjectId = signal<string | null>(null);
  readonly renameProjectName = signal('');
  readonly isEditingDescription = signal(false);
  readonly sessionExpired = signal(false);
  readonly loginModalOpen = signal(false);
  readonly reloginRequested = signal(false);
  readonly currentUserId = signal<string | null>(null);
  readonly offlineMode = signal(false);
  readonly configurationError = signal<string | null>(null);
  readonly filteredProjects = computed(() => {
    const query = this.unifiedSearchQuery().trim().toLocaleLowerCase();
    return this.projects().filter(project => project.name.toLocaleLowerCase().includes(query));
  });
  private draftDescription = '';
  private readonly noAction = (): void => {};
  private readonly announce = (label: string): void => { this.result.set(label); };
  readonly closeLoginModal = (): void => { this.loginModalOpen.set(false); };
  readonly notePreviewOnlyAuth = (): void => { this.announce('预览中不执行认证'); };

  readonly surface = {
    state: {
      authCoord: { sessionEmail: signal<string | null>(null) },
      focusChrome: this.focusChrome,
      focusPrefs: { isBlackBoxEnabled: signal(true) },
      // Keep the real deferred placeholder: no sync/auth providers are instantiated.
      focusSyncControllers: { mountState: { shouldMountDeferredSyncStatus: this.mountSyncStatus } },
      projectCoord: {
        renamingProjectId: this.renamingProjectId,
        renameProjectName: this.renameProjectName,
        expandedProjectId: this.expandedProjectId,
        isEditingDescription: this.isEditingDescription,
        isDeleting: signal(false),
      },
      searchLazyLoad: { searchResults: signal<never[]>([]), filteredProjects: this.filteredProjects },
      supabaseClient: { configurationError: this.configurationError },
      activeProjectId: this.activeProjectId,
      currentUserId: this.currentUserId,
      deletedTasks: signal<never[]>([]),
      isMobile: this.isMobile,
      isSidebarOpen: this.isSidebarOpen,
      offlineMode: this.offlineMode,
      projects: this.projects,
      sessionExpired: this.sessionExpired,
      unifiedSearchQuery: this.unifiedSearchQuery,
    },
    interaction: {
      actions: {
        createNewProject: () => {
          const project = this.createProject('新建演示项目');
          this.projects.update(projects => [...projects, project]);
          this.activeProjectId.set(project.id);
        },
        clearUnifiedSearch: () => this.unifiedSearchQuery.set(''),
        onUnifiedSearchInput: (event: Event) => this.unifiedSearchQuery.set((event.target as HTMLInputElement).value),
        selectProject: (id: string) => this.activeProjectId.set(id),
        handleProjectDoubleClick: (id: string, event: Event) => {
          event.stopPropagation();
          this.expandedProjectId.update(current => current === id ? null : id);
        },
        onProjectCardClick: (event: Event) => event.stopPropagation(),
        projectDraft: (id: string) => ({ description: this.projects().find(project => project.id === id)?.description ?? '' }),
        startProjectDescriptionEdit: (event: Event) => { event.stopPropagation(); this.isEditingDescription.set(true); },
        onProjectDescriptionInput: (_id: string, event: Event) => { this.draftDescription = (event.target as HTMLTextAreaElement).value; },
        saveProjectDetails: (id: string) => {
          this.projects.update(projects => projects.map(project => project.id === id ? { ...project, description: this.draftDescription } : project));
          this.isEditingDescription.set(false);
        },
        startRenameProject: (id: string, name: string, event: Event) => {
          event.stopPropagation(); this.renamingProjectId.set(id); this.renameProjectName.set(name);
        },
        onRenameProjectNameInput: (event: Event) => this.renameProjectName.set((event.target as HTMLInputElement).value),
        executeRenameProject: () => this.renameProject(),
        onRenameKeydown: (event: KeyboardEvent) => {
          if (event.key === 'Enter') this.renameProject();
          if (event.key === 'Escape') this.renamingProjectId.set(null);
        },
        enterProject: () => this.announce('已选择演示项目；没有打开真实工作区'),
        confirmDeleteProject: () => this.announce('演示中没有删除项目'),
        onSearchTaskClick: this.noAction,
        openConfigHelpModal: () => this.announce('配置帮助入口（演示）'),
        openDashboardAtConflicts: () => this.announce('同步详情入口（演示）'),
        openDashboardAtQueue: () => this.announce('待核对队列入口（演示），未写云端'),
        openLoginModal: () => {
          this.loginModalOpen.set(true);
          this.announce('登录入口已在本页打开；没有请求认证');
        },
        openSettings: () => this.announce('设置入口（演示）'),
        openTrashModal: () => this.announce('回收站入口（演示）'),
        startRelogin: () => {
          this.reloginRequested.set(true);
          this.announce('已进入重新登录状态（演示），没有请求认证');
        },
      },
      sidebarResize: { isResizingAny: signal(false), startSidebarResize: this.noAction },
      touchGestures: {
        onSidebarTouchStart: this.noAction, onSidebarTouchMove: this.noAction, onSidebarTouchEnd: this.noAction,
      },
    },
    modal: { actions: { isLoading: () => false } },
    tools: {
      bindings: {
        focusSessionTriggerComponent: signal<Type<unknown> | null>(null),
        blackBoxRecorderComponent: signal<Type<unknown> | null>(null),
        blackBoxRecorderOutletInputs: {},
      },
      sidebar: {
        onToolsIntent: this.noAction,
        loadFocusSessionTriggerComponent: async () => { this.announce('工具加载仅为演示，没有加载真实专注模式'); return null; },
        loadBlackBoxRecorderComponent: async () => { this.announce('录音入口仅为演示，没有请求麦克风'); return null; },
      },
      panelToolsIntent: { register: () => ({ unregister: this.noAction }) },
    },
  } as unknown as WorkspaceShellTemplateSurface;

  reset(state: string): void {
    this.browserFullscreen.reset(state);
    this.isReadOnlyFollower.set(state === 'follower-recovery');
    this.sharedFocusPhase.set(state === 'follower-recovery' ? 'focused' : 'idle');
    const isMobileReview = state.startsWith('mobile-sync-review');
    const isReview = isMobileReview || state.startsWith('desktop-sync-review');
    const isMobileSession = state.startsWith('mobile-session-');
    this.mountSyncStatus.set(isReview || isMobileSession);
    const isExceptionStack = state === 'mobile-exception-stack';
    const isExpired = state === 'expired' || state === 'relogin-result' || isExceptionStack || state === 'mobile-session-expired-dark';
    this.isMobile.set(state === 'mobile' || state.endsWith('-mobile') || isExceptionStack || isMobileReview || isMobileSession);
    this.sidebarWidth.set(this.isMobile() ? 240 : 280);
    this.isSidebarOpen.set(true);
    this.result.set('');
    this.unifiedSearchQuery.set('');
    this.expandedProjectId.set(null);
    this.renamingProjectId.set(null);
    this.isEditingDescription.set(false);
    this.sessionExpired.set(isExpired);
    this.loginModalOpen.set(state === 'relogin-result');
    this.reloginRequested.set(false);
    this.currentUserId.set(isExpired ? 'preview-expired-user' : isMobileSession ? 'preview-user' : null);
    this.offlineMode.set(isExceptionStack);
    this.configurationError.set(isExceptionStack ? '演示配置不可用（不访问网络）' : null);
    const names = state === 'long-name'
      ? ['Alpha Protocol · 移动端与桌面端界面一致性优化及验收', '日常安排', '资料整理']
      : ['Alpha Protocol', '日常安排', '资料整理'];
    this.projects.set(names.map(name => this.createProject(name)));
    this.activeProjectId.set(this.projects()[0].id);
    this.draftDescription = this.projects()[0].description;
    if (state === 'rename' || state === 'rename-mobile') {
      this.renamingProjectId.set(this.projects()[0].id);
      this.renameProjectName.set(this.projects()[0].name);
    }
    if (state === 'description-edit' || state === 'description-edit-mobile') {
      this.expandedProjectId.set(this.projects()[0].id);
      this.isEditingDescription.set(true);
    }
  }

  private createProject(name: string): SidebarPreviewProject {
    return { id: crypto.randomUUID(), name, createdDate: '2026-11-28T08:00:00Z', description: '只保存在本页内存中的项目简介。' };
  }

  private renameProject(): void {
    const name = this.renameProjectName().trim();
    const id = this.renamingProjectId();
    if (name && id) this.projects.update(projects => projects.map(project => project.id === id ? { ...project, name } : project));
    this.renamingProjectId.set(null);
  }
}
