import { FLOATING_TREE_CONFIG } from '../config/layout.config';
import { projectVisibleTaskHierarchy, collectTaskSubtreeIds } from '../utils/task-visible-hierarchy';
import { Injectable, computed, inject, signal } from '@angular/core';
import { Project, Task, Connection, UnfinishedItem, ViewState } from '../models';
import { LayoutService } from './layout.service';
import { UiStateService } from './ui-state.service';
import { TaskStore, ProjectStore, ConnectionStore } from '../core-bridge';
import { SUPERSCRIPT_DIGITS } from '../config';
import { AUTH_CONFIG } from '../config/auth.config';
import { summarizeMarkdownTodos } from '../utils/markdown-todo';
import { AuthService } from './auth.service';
import {
  localBackupUiRestoreWriterQuiescence,
  type LocalBackupUiRestoreWriterContinuation,
} from './local-backup-ui-restore-writer-quiescence.service';
import type {
  ConnectionStoreStateSnapshot,
  ProjectStoreStateSnapshot,
  TaskStoreStateSnapshot,
} from '../app/core/state/store-data-safety.helpers';

/**
 * 任务连接信息（缓存用）
 * 用于 O(1) 查询任务的出入连接
 */
export interface TaskConnectionInfo {
  outgoing: { connectionId: string; targetId: string; targetTask: Task | undefined; description?: string; relationKind?: Connection['relationKind'] }[];
  incoming: { connectionId: string; sourceId: string; sourceTask: Task | undefined; description?: string; relationKind?: Connection['relationKind'] }[];
}

interface TaskTodoSnapshot {
  unfinishedItems: UnfinishedItem[];
  total: number;
  completed: number;
  pending: number;
}

interface ProjectStateStoreSnapshot {
  tasks: TaskStoreStateSnapshot;
  projects: ProjectStoreStateSnapshot;
  connections: ConnectionStoreStateSnapshot;
}

export type BeforeActiveProjectChangeListener = (
  previousProjectId: string | null,
  nextProjectId: string | null,
) => void;

export type ActiveProjectOwner = Readonly<{
  projectId: string | null;
  generation: number;
}>;

export type ProjectStateMutationFence = Readonly<{
  ownerUserId: string;
  taskRevision: number;
  connectionRevision: number;
  projectRevision: number;
  authoritativeCatalogRevision: number;
}>;

const VIEWPORT_STORAGE_PREFIX = 'nanoflow.flow-viewport.v1';

function isViewport(value: unknown): value is ViewState {
  if (!value || typeof value !== 'object') return false;
  const view = value as Partial<ViewState>;
  return typeof view.scale === 'number' && Number.isFinite(view.scale) && view.scale > 0
    && Number.isFinite(view.positionX) && Number.isFinite(view.positionY);
}

function assertUniqueAuthoritativeIds(projects: Project[]): void {
  const projectIds = new Set<string>();
  const taskIds = new Set<string>();
  const connectionIds = new Set<string>();
  for (const project of projects) {
    if (projectIds.has(project.id)) {
      throw new Error(`Duplicate project id in authoritative replacement: ${project.id}`);
    }
    projectIds.add(project.id);

    if (Array.isArray(project.tasks)) {
      for (const task of project.tasks) {
        if (taskIds.has(task.id)) {
          throw new Error(`Duplicate task id in authoritative replacement: ${task.id}`);
        }
        taskIds.add(task.id);
      }
    }

    if (Array.isArray(project.connections)) {
      for (const connection of project.connections) {
        if (connectionIds.has(connection.id)) {
          throw new Error(`Duplicate connection id in authoritative replacement: ${connection.id}`);
        }
        connectionIds.add(connection.id);
      }
    }
  }
}

/**
 * 项目状态服务
 * 从 StoreService 拆分出来，专注于项目和任务的状态管理
 * 
 * 【架构升级】
 * 底层使用 TaskStore/ProjectStore/ConnectionStore 实现 O(1) 查找
 * 对外保持原有接口兼容
 * 
 * 【职责边界】
 * ✓ 项目/任务/连接的状态存储（通过 Store 代理）
 * ✓ 计算属性（stages, unassignedTasks, deletedTasks 等）
 * ✓ 纯状态读取操作
 * ✓ displayId 压缩显示
 * ✗ 数据修改操作 → TaskOperationService
 * ✗ 数据持久化 → SyncCoordinatorService
 * ✗ UI 状态 → UiStateService
 */
@Injectable({
  providedIn: 'root'
})
export class ProjectStateService {
  private layoutService = inject(LayoutService);
  private uiState = inject(UiStateService);
  private readonly authService = inject(AuthService, { optional: true });
  
  // ========== 新架构：底层 Store ==========
  private readonly taskStore = inject(TaskStore);
  private readonly projectStore = inject(ProjectStore);
  private readonly connectionStore = inject(ConnectionStore);
  private readonly beforeActiveProjectChangeListeners = new Set<BeforeActiveProjectChangeListener>();
  private readonly localViewports = signal(new Map<string, ViewState>());
  private activeProjectGeneration = 0;
  private authoritativeCatalogOwnerUserId: string | null = null;
  private authoritativeCatalogRevision = 0;
  
  // ========== 核心数据状态（代理到 Store） ==========
  
  /** 项目列表 - 代理到 ProjectStore */
  readonly projects = computed(() => this.projectStore.projects());
  
  /** 活动项目 ID；所有写入必须通过 setActiveProjectId。 */
  readonly activeProjectId = this.projectStore.activeProjectId.asReadonly();

  // ========== 计算属性 ==========

  readonly activeProject = computed(() => {
    const projectId = this.projectStore.activeProjectId();
    return projectId ? this.getProjectWithCurrentData(projectId) ?? null : null;
  });

  /** 当前项目的任务列表 - 使用 TaskStore O(1) 查找 */
  readonly tasks = computed(() => {
    const projectId = this.activeProjectId();
    if (!projectId) return [];
    return this.taskStore.getTasksByProject(projectId);
  });

  /** 主视图共用的任务投影；完整实体保留在 tasks 中用于归档恢复和数据导出。 */
  readonly visibleTasks = computed(() => {
    return this.tasks().filter(task => !task.deletedAt && task.status !== 'archived');
  });

  readonly displayTasks = computed(() => projectVisibleTaskHierarchy(this.tasks()));

  readonly stages = computed(() => {
    const assigned = this.displayTasks().filter(task => task.stage !== null);
    
    const stagesMap = new Map<number, Task[]>();
    assigned.forEach(t => {
      if (!stagesMap.has(t.stage!)) stagesMap.set(t.stage!, []);
      stagesMap.get(t.stage!)!.push(t);
    });
    
    stagesMap.forEach((val) => {
      val.sort((a, b) => a.order - b.order);
    });
    
    const sortedKeys = Array.from(stagesMap.keys()).sort((a, b) => a - b);
    return sortedKeys.map(k => ({
      stageNumber: k,
      tasks: stagesMap.get(k)!
    }));
  });

  readonly unassignedTasks = computed(() => {
    return this.visibleTasks().filter(task => task.stage === null);
  });

  /** 已删除（回收站）中的任务 */
  readonly deletedTasks = computed(() => {
    return this.tasks().filter(t => t.deletedAt);
  });

  private readonly filteredTaskTodoSnapshot = computed<TaskTodoSnapshot>(() => {
    const filter = this.uiState.filterMode();
    let scope: Set<string> | undefined;

    if (filter !== 'all') {
      scope = collectTaskSubtreeIds(this.tasks(), filter);
    }

    return this.collectTaskTodoSnapshot(scope);
  });

  private readonly projectTaskTodoSnapshot = computed<TaskTodoSnapshot>(() => {
    return this.collectTaskTodoSnapshot();
  });

  private collectTaskTodoSnapshot(scope?: ReadonlySet<string>): TaskTodoSnapshot {
    const tasks = this.displayTasks();
    const unfinishedItems: UnfinishedItem[] = [];
    let total = 0;
    let completed = 0;

    tasks.forEach(task => {
      if (scope && !scope.has(task.id)) return;

      const todoStats = this.extractTaskTodoStats(task.content || '');
      total += todoStats.total;
      completed += todoStats.completed;

      todoStats.unfinishedItems.forEach(item => {
        unfinishedItems.push({
          taskId: task.id,
          taskDisplayId: task.displayId,
          todoIndex: item.index,
          text: item.text,
        });
      });
    });

    return {
      unfinishedItems,
      total,
      completed,
      pending: total - completed,
    };
  }

  readonly unfinishedItems = computed<UnfinishedItem[]>(() => {
    return this.filteredTaskTodoSnapshot().unfinishedItems;
  });

  readonly taskTodoStats = computed(() => {
    const snapshot = this.projectTaskTodoSnapshot();
    return {
      total: snapshot.total,
      completed: snapshot.completed,
      pending: snapshot.pending,
    };
  });

  readonly rootTasks = computed(() => {
    const display = this.displayTasks();
    const byId = new Map(display.map(task => [task.id, task]));
    const pendingRoots = new Set<string>();
    for (const task of display) {
      if (!this.extractTaskTodoStats(task.content || '').pending) continue;
      let current = task;
      const seen = new Set<string>();
      while (current.parentId && !seen.has(current.id) && seen.size < FLOATING_TREE_CONFIG.MAX_SUBTREE_DEPTH) {
        seen.add(current.id);
        const parent = byId.get(current.parentId);
        if (!parent) break;
        current = parent;
      }
      pendingRoots.add(current.id);
    }
    return display.filter(task => task.stage === 1 && pendingRoots.has(task.id));
  });

  readonly allStage1Tasks = computed(() => this.displayTasks()
    .filter(task => task.stage === 1).sort((a, b) => a.rank - b.rank));

  private extractTaskTodoStats(content: string): {
    total: number;
    completed: number;
    pending: number;
    unfinishedItems: Array<{
      index: number;
      text: string;
    }>;
  } {
    const summary = summarizeMarkdownTodos(content);
    return {
      total: summary.total,
      completed: summary.completed,
      pending: summary.pending,
      unfinishedItems: summary.items
        .filter(item => !item.checked)
        .map(item => ({
          index: item.index,
          text: item.text,
        })),
    };
  }

  /**
   * 【性能优化】所有任务的连接关系缓存
   * 
   * 将 O(n²) 的逐任务查询优化为 O(n) 的一次性计算 + O(1) 查找
   * 返回 Map<taskId, { outgoing, incoming }>
   * 
   * 只在 tasks 或 connections 变化时重新计算
   */
  readonly taskConnectionsMap = computed(() => {
    const project = this.activeProject();
    if (!project) return new Map<string, TaskConnectionInfo>();
    
    const tasks = project.tasks;
    const connections = project.connections;
    
    // 构建任务 ID -> Task 映射（O(n)）
    const taskMap = new Map<string, Task>();
    for (const t of tasks) {
      taskMap.set(t.id, t);
    }
    
    // 初始化结果 Map
    const result = new Map<string, TaskConnectionInfo>();
    for (const t of tasks) {
      result.set(t.id, { outgoing: [], incoming: [] });
    }
    
    // 一次遍历 connections 构建所有连接关系（O(m)）
    for (const conn of connections) {
      // 【P1-13 修复】跳过软删除的连接
      if (conn.deletedAt) continue;
      // 添加到 source 的 outgoing
      const sourceInfo = result.get(conn.source);
      if (sourceInfo) {
        sourceInfo.outgoing.push({
          connectionId: conn.id,
          targetId: conn.target,
          targetTask: taskMap.get(conn.target),
          description: conn.description,
          ...(conn.relationKind === undefined ? {} : { relationKind: conn.relationKind }),
        });
      }
      
      // 添加到 target 的 incoming
      const targetInfo = result.get(conn.target);
      if (targetInfo) {
        targetInfo.incoming.push({
          connectionId: conn.id,
          sourceId: conn.source,
          sourceTask: taskMap.get(conn.source),
          description: conn.description,
          ...(conn.relationKind === undefined ? {} : { relationKind: conn.relationKind }),
        });
      }
    }
    
    return result;
  });

  // ========== 公共方法 ==========

  /**
   * 压缩 displayId 显示
   */
  compressDisplayId(displayId: string): string {
    if (!displayId || displayId === '?') return displayId;
    
    const parts = displayId.split(',');
    const result: string[] = [];
    let i = 0;
    
    while (i < parts.length) {
      const current = parts[i];
      let count = 1;
      
      while (i + count < parts.length && parts[i + count] === current) {
        count++;
      }
      
      if (count >= 5) {
        const superscript = String(count).split('').map(d => SUPERSCRIPT_DIGITS[d]).join('');
        result.push(current + superscript);
      } else {
        for (let j = 0; j < count; j++) {
          result.push(current);
        }
      }
      
      i += count;
    }
    
    return result.join(',');
  }

  /**
   * 获取任务的关联连接
   * 
   * 【性能优化】使用 taskConnectionsMap 缓存，O(1) 查找
   * 只有在 tasks 或 connections 变化时才重新计算缓存
   */
  getTaskConnections(taskId: string): TaskConnectionInfo {
    const cached = this.taskConnectionsMap().get(taskId);
    if (cached) return cached;
    
    // 如果缓存中没有（可能是新任务还未进入缓存），返回空结果
    return { outgoing: [], incoming: [] };
  }

  /**
   * 获取当前项目的视图状态
   */
  getViewState(): { scale: number; positionX: number; positionY: number } | null {
    const project = this.activeProject();
    if (!project?.viewState) return null;
    return project.viewState;
  }

  /**
   * 获取项目（用于外部读取）
   */
  getProject(projectId: string): Project | undefined {
    return this.projectStore.getProject(projectId);
  }

  /**
   * 获取指定项目，并将 tasks/connections 从 Store 实时化
   *
   * 写入云端或 durable 队列时禁止直接使用 ProjectStore 壳对象，
   * 否则 metadata-only / stale shell 里的旧任务结构会被重新推回云端。
   */
  getProjectWithCurrentData(projectId: string): Project | undefined {
    const project = this.projectStore.getProject(projectId);
    if (!project) {
      return undefined;
    }

    return {
      ...project,
      ...this.readViewportOverride(projectId),
      tasks: this.taskStore.getTasksByProject(projectId),
      connections: this.connectionStore.getConnectionsByProject(projectId),
    };
  }

  /**
   * 获取所有项目，并将 tasks/connections 从 Store 实时化
   *
   * ProjectStore 中 Project.tasks 可能因 setProjectsMetadataOnly 等路径变陈旧，
   * 此方法以 TaskStore/ConnectionStore 为真值来源重建 tasks/connections，
   * 保证离线快照和云端推送包含最新数据。
   */
  getProjectsWithCurrentData(): Project[] {
    return this.projectStore.projects().map(p => ({
      ...p,
      ...this.readViewportOverride(p.id),
      tasks: this.taskStore.getTasksByProject(p.id),
      connections: this.connectionStore.getConnectionsByProject(p.id),
    }));
  }

  // ========== 内部更新方法（供 StoreService 调用） ==========

  /**
   * 直接更新项目列表
   * 同时更新 ProjectStore、TaskStore、ConnectionStore
   */
  setProjects(
    projects: Project[],
    ownerUserId?: string,
    continuation?: LocalBackupUiRestoreWriterContinuation,
  ): void {
    const owner = this.resolveWriteOwner(ownerUserId);
    this.runGuardedProjectStateMutation(() => {
      assertUniqueAuthoritativeIds(projects);
      const snapshot = this.captureStoreSnapshot();
      try {
        this.replaceProjects(projects, owner, continuation);
        if (this.authoritativeCatalogOwnerUserId !== owner) {
          this.authoritativeCatalogRevision += 1;
          this.authoritativeCatalogOwnerUserId = owner;
        }
      } catch (error) {
        this.restoreStoreSnapshot(snapshot, owner);
        throw error;
      }
    }, owner, continuation);
  }

  replaceProjectsForRestore(ownerUserId: string, projects: Project[]): void {
    this.setProjects(projects, ownerUserId);
  }

  assertWriteOwner(ownerUserId: string): void {
    this.resolveWriteOwner(ownerUserId);
  }

  /** Runtime proof that ProjectStore/TaskStore/ConnectionStore were authoritatively hydrated for this owner. */
  hasAuthoritativeProjectCatalog(ownerUserId?: string): boolean {
    try {
      return this.authoritativeCatalogOwnerUserId === this.resolveWriteOwner(ownerUserId);
    } catch {
      return false;
    }
  }

  /** Captures all authoritative Store writers, including direct parking/hydration writes. */
  captureMutationFence(ownerUserId?: string): ProjectStateMutationFence {
    const owner = this.resolveWriteOwner(ownerUserId);
    return {
      ownerUserId: owner,
      taskRevision: this.taskStore.mutationRevision,
      connectionRevision: this.connectionStore.mutationRevision,
      projectRevision: this.projectStore.mutationRevision,
      authoritativeCatalogRevision: this.authoritativeCatalogRevision,
    };
  }

  isMutationFenceCurrent(fence: ProjectStateMutationFence): boolean {
    try {
      return fence.ownerUserId === this.resolveWriteOwner(fence.ownerUserId)
        && fence.taskRevision === this.taskStore.mutationRevision
        && fence.connectionRevision === this.connectionStore.mutationRevision
        && fence.projectRevision === this.projectStore.mutationRevision
        && fence.authoritativeCatalogRevision === this.authoritativeCatalogRevision;
    } catch {
      return false;
    }
  }

  private replaceProjects(
    projects: Project[],
    ownerUserId: string,
    continuation?: LocalBackupUiRestoreWriterContinuation,
  ): void {
    const incomingProjectIds = new Set(projects.map(project => project.id));
    const activeProjectId = this.projectStore.activeProjectId();
    if (activeProjectId && !incomingProjectIds.has(activeProjectId)) {
      this.setActiveProjectId(null, ownerUserId, continuation);
    }
    this.taskStore.clearProjectsExcept(incomingProjectIds);
    this.connectionStore.clearProjectsExcept(incomingProjectIds);

    // 更新 ProjectStore
    this.projectStore.setProjects(projects);
    
    // 同步任务和连接到对应 Store（批量操作，单次 Map 克隆）
    // 注意：使用 Array.isArray 而非 length 检查，确保空数组也能正确同步
    // 这对于撤销操作恢复到空连接状态至关重要
    const taskEntries: { tasks: Task[]; projectId: string }[] = [];
    const connectionEntries: { connections: Connection[]; projectId: string }[] = [];
    
    for (const project of projects) {
      if (Array.isArray(project.tasks)) {
        taskEntries.push({ tasks: project.tasks, projectId: project.id });
      }
      if (Array.isArray(project.connections)) {
        connectionEntries.push({ connections: project.connections, projectId: project.id });
      }
    }
    
    if (taskEntries.length > 0) {
      this.taskStore.setTasksForMultipleProjects(taskEntries);
    }
    if (connectionEntries.length > 0) {
      this.connectionStore.setConnectionsForMultipleProjects(connectionEntries);
    }
  }

  private captureStoreSnapshot(): ProjectStateStoreSnapshot {
    return {
      tasks: this.taskStore.captureState(),
      projects: this.projectStore.captureState(),
      connections: this.connectionStore.captureState(),
    };
  }

  private restoreStoreSnapshot(snapshot: ProjectStateStoreSnapshot, ownerUserId: string): void {
    this.taskStore.restoreState(snapshot.tasks);
    this.connectionStore.restoreState(snapshot.connections);
    this.setActiveProjectId(snapshot.projects.activeProjectId, ownerUserId);
    this.projectStore.restoreState(snapshot.projects);
  }

  /**
   * 仅更新项目元数据（不触碰 TaskStore / ConnectionStore）
   *
   * 适用于 syncProjectListMetadata 等只更新项目 name/description/updatedAt 的场景。
   * 空壳项目（tasks: []）不会覆盖 TaskStore 中已加载好的任务数据。
   */
  setProjectsMetadataOnly(projects: Project[], ownerUserId?: string): void {
    const owner = this.resolveWriteOwner(ownerUserId);
    this.runGuardedProjectStateMutation(() => {
      if (this.authoritativeCatalogOwnerUserId !== owner || projects.length === 0) {
        if (this.authoritativeCatalogOwnerUserId !== null) this.authoritativeCatalogRevision += 1;
        this.authoritativeCatalogOwnerUserId = null;
      }
      const incomingProjectIds = new Set(projects.map(project => project.id));
      const activeProjectId = this.projectStore.activeProjectId();
      if (activeProjectId && !incomingProjectIds.has(activeProjectId)) {
        this.setActiveProjectId(null, owner);
      }
      this.projectStore.setProjects(projects);
    }, owner);
  }

  /**
   * 更新项目列表
   * 兼容旧的 updater 模式
   */
  updateProjects(
    updater: (projects: Project[]) => Project[],
    ownerUserId?: string,
    continuation?: LocalBackupUiRestoreWriterContinuation,
  ): void {
    // ProjectStore 只保证项目壳元数据最新；tasks/connections 的权威状态在独立 Store。
    // updater 若从陈旧壳开始，会把旧 stage/parentId 或缺失任务重新灌回 TaskStore。
    const currentProjects = this.getProjectsWithCurrentData();
    const updatedProjects = updater(currentProjects);
    this.setProjects(updatedProjects, ownerUserId, continuation);
  }

  updateProjectsForOwner(
    ownerUserId: string,
    updater: (projects: Project[]) => Project[],
    continuation?: LocalBackupUiRestoreWriterContinuation,
  ): void {
    this.updateProjects(updater, ownerUserId, continuation);
  }

  /**
   * 设置活动项目 ID
   */
  setActiveProjectId(
    projectId: string | null,
    ownerUserId?: string,
    continuation?: LocalBackupUiRestoreWriterContinuation,
  ): void {
    const owner = this.resolveWriteOwner(ownerUserId);
    this.runGuardedProjectStateMutation(() => {
      const previousProjectId = this.projectStore.activeProjectId();
      if (previousProjectId === projectId) return;
      this.activeProjectGeneration += 1;
      for (const listener of [...this.beforeActiveProjectChangeListeners]) {
        listener(previousProjectId, projectId);
      }
      this.projectStore.activeProjectId.set(projectId);
    }, owner, continuation);
  }

  setActiveProjectIdForOwner(
    ownerUserId: string,
    projectId: string | null,
    continuation?: LocalBackupUiRestoreWriterContinuation,
  ): void {
    this.setActiveProjectId(projectId, ownerUserId, continuation);
  }

  captureActiveProjectOwner(): ActiveProjectOwner {
    return { projectId: this.projectStore.activeProjectId(), generation: this.activeProjectGeneration };
  }

  isActiveProjectOwnerCurrent(owner: ActiveProjectOwner): boolean {
    return owner.projectId === this.projectStore.activeProjectId()
      && owner.generation === this.activeProjectGeneration;
  }

  registerBeforeActiveProjectChange(listener: BeforeActiveProjectChangeListener): () => void {
    this.beforeActiveProjectChangeListeners.add(listener);
    return () => this.beforeActiveProjectChangeListeners.delete(listener);
  }

  /**
   * 创建新项目
   * 生成新项目对象，包含唯一 ID 和初始化信息
   */
  createNewProject(name: string, description: string): Project {
    return {
      id: crypto.randomUUID(),
      name,
      description,
      createdDate: new Date().toISOString(),
      tasks: [],
      connections: [],
      updatedAt: new Date().toISOString(),
      version: 1,
    };
  }

  /**
   * 清空数据
   */
  clearData(ownerUserId?: string): void {
    const owner = this.resolveWriteOwner(ownerUserId);
    this.runGuardedProjectStateMutation(() => {
      this.setActiveProjectId(null, owner);
      this.projectStore.clear();
      this.taskStore.clear();
      this.connectionStore.clear();
      if (this.authoritativeCatalogOwnerUserId !== null) this.authoritativeCatalogRevision += 1;
      this.authoritativeCatalogOwnerUserId = null;
    }, owner);
  }
  
  // ========== 新增：O(1) 查找方法 ==========
  
  /**
   * 获取单个任务 - O(1)
   */
  getTask(taskId: string): Task | undefined {
    return this.taskStore.getTask(taskId);
  }
  
  /**
   * 获取单个连接 - O(1)
   */
  getConnection(connectionId: string): Connection | undefined {
    return this.connectionStore.getConnection(connectionId);
  }
  
  /**
   * 更新单个任务
   */
  updateTask(task: Task, projectId?: string): void {
    this.runGuardedProjectStateMutation(() => {
      const pid = projectId || this.activeProjectId();
      if (pid) this.taskStore.setTask(task, pid);
    });
  }
  
  /**
   * 更新单个连接
   */
  updateConnection(connection: Connection, projectId?: string): void {
    this.runGuardedProjectStateMutation(() => {
      const pid = projectId || this.activeProjectId();
      if (pid) this.connectionStore.setConnection(connection, pid);
    });
  }

  /**
   * 批量更新任务（单次 Map 克隆）
   * 与循环调用 updateTask 相比，减少 N 次 Map 克隆为 1 次
   */
  bulkUpdateTasks(tasks: Task[], projectId?: string): void {
    this.runGuardedProjectStateMutation(() => {
      const pid = projectId || this.activeProjectId();
      if (pid) this.taskStore.bulkSetTasks(tasks, pid);
    });
  }

  /**
   * 批量删除任务（单次 Map 克隆）
   */
  bulkRemoveTasks(taskIds: string[], projectId?: string): void {
    this.runGuardedProjectStateMutation(() => {
      const pid = projectId || this.activeProjectId();
      if (pid) this.taskStore.bulkRemoveTasks(taskIds, pid);
    });
  }

  /**
   * 批量更新连接（单次 Map 克隆）
   */
  bulkUpdateConnections(connections: Connection[], projectId?: string): void {
    this.runGuardedProjectStateMutation(() => {
      const pid = projectId || this.activeProjectId();
      if (pid) this.connectionStore.bulkSetConnections(connections, pid);
    });
  }

  /**
   * 批量删除连接（单次 Map 克隆）
   */
  bulkRemoveConnections(connectionIds: string[], projectId?: string): void {
    this.runGuardedProjectStateMutation(() => {
      const pid = projectId || this.activeProjectId();
      if (pid) this.connectionStore.bulkRemoveConnections(connectionIds, pid);
    });
  }

  private resolveProjectStateOwnerUserId(): string {
    return this.authService?.currentUserId()
      || this.authService?.peekPersistedSessionIdentity?.()?.userId
      || AUTH_CONFIG.LOCAL_MODE_USER_ID;
  }

  private resolveWriteOwner(ownerUserId?: string): string {
    const currentOwnerUserId = this.resolveProjectStateOwnerUserId();
    if (ownerUserId !== undefined && ownerUserId !== currentOwnerUserId) {
      throw new Error('project state write owner does not match the authenticated owner');
    }
    return ownerUserId ?? currentOwnerUserId;
  }

  private runGuardedProjectStateMutation<T>(
    write: () => T,
    ownerUserId = this.resolveProjectStateOwnerUserId(),
    continuation?: LocalBackupUiRestoreWriterContinuation,
  ): T {
    return continuation
      ? localBackupUiRestoreWriterQuiescence.runContinuationSync(
        ownerUserId, 'project-state', continuation, write,
      )
      : localBackupUiRestoreWriterQuiescence.guardSync(ownerUserId, 'project-state', write);
  }
  
  /**
   * 重命名项目
   * 返回 true 表示成功，false 表示无效名称
   */
  renameProject(projectId: string, newName: string): boolean {
    const trimmed = newName.trim();
    if (!trimmed) return false;
    
    this.updateProjects(projects => projects.map(p => 
      p.id === projectId ? { ...p, name: trimmed } : p
    ));
    return true;
  }
  
  /** The viewport is a device preference. Persisting it must not commit a project snapshot. */
  updateViewState(projectId: string, viewState: Partial<ViewState>): void {
    const project = this.projectStore.getProject(projectId);
    if (!project) return;
    const previous = this.readViewportOverride(projectId).viewState ?? project.viewState;
    const next = {
      scale: viewState.scale ?? previous?.scale ?? 1,
      positionX: viewState.positionX ?? previous?.positionX ?? 0,
      positionY: viewState.positionY ?? previous?.positionY ?? 0,
    };
    if (!isViewport(next)) return;
    const key = this.viewportStorageKey(projectId);
    this.localViewports.update(views => new Map(views).set(key, next));
    try {
      localStorage.setItem(key, JSON.stringify(next));
    } catch {
      // Retain the preference in memory when browser storage is unavailable.
    }
  }

  private readViewportOverride(projectId: string): { viewState?: ViewState } {
    const key = this.viewportStorageKey(projectId);
    const value = this.localViewports().get(key);
    if (value) return { viewState: { ...value } };
    try {
      const raw = localStorage.getItem(key);
      const stored: unknown = raw === null ? null : JSON.parse(raw);
      if (isViewport(stored)) return { viewState: stored };
    } catch {
      // Older snapshots still carry their original viewState.
    }
    return {};
  }

  private viewportStorageKey(projectId: string): string {
    const owner = encodeURIComponent(this.resolveProjectStateOwnerUserId());
    return `${VIEWPORT_STORAGE_PREFIX}:${owner}:${encodeURIComponent(projectId)}`;
  }
}
