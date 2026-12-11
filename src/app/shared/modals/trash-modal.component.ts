import { Component, Injector, inject, signal, Output, EventEmitter, Input, computed, ChangeDetectionStrategy } from '@angular/core';
import { CommonModule } from '@angular/common';
import { ProjectStateService } from '../../../services/project-state.service';
import { TaskOperationAdapterService } from '../../../services/task-operation-adapter.service';
import type { ProjectUiOwner, TaskRestoreOutcome } from '../../../services/task-operation-trash-adapter.controller';
import type { TrashRestorePreview, TrashRestoreRefusal } from '../../../services/task-trash.service';
import { ToastService } from '../../../services/toast.service';
import { Task } from '../../../models';
import { FLOATING_TREE_CONFIG, TRASH_CONFIG } from '../../../config';

interface TrashChildCountIndex {
  childIdsByParent: Map<string, string[]>;
  parentIdByTaskId: Map<string, string | null>;
  remainingChildrenByTaskId: Map<string, number>;
  childCountByTaskId: Map<string, number>;
}

/**
 * 回收站模态框组件
 * 展示已删除和已归档的任务并提供恢复/永久删除功能
 */
@Component({
  selector: 'app-trash-modal',
  standalone: true,
  imports: [CommonModule],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @if (show) {
      <div class="fixed inset-0 z-50 flex items-center justify-center bg-black/40 backdrop-blur-sm animate-fade-in"
           (click)="close.emit()">
        <div class="bg-white dark:bg-stone-900 rounded-2xl shadow-2xl border border-stone-200 dark:border-stone-700 overflow-hidden w-full max-w-lg mx-4 animate-scale-in max-h-[80vh] flex flex-col"
             (click)="$event.stopPropagation()">
          
          <!-- 标题栏 -->
          <div class="px-5 py-4 border-b border-stone-100 dark:border-stone-700 flex items-center justify-between flex-shrink-0">
            <div class="flex items-center gap-3">
              <div class="w-10 h-10 rounded-full bg-stone-100 dark:bg-stone-800 flex items-center justify-center">
                <svg class="w-5 h-5 text-stone-500 dark:text-stone-400" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2">
                  <path stroke-linecap="round" stroke-linejoin="round" d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16" />
                </svg>
              </div>
              <div>
                <h3 class="text-lg font-bold text-stone-800 dark:text-stone-100">回收站</h3>
                <p class="text-xs text-stone-500 dark:text-stone-400">
                  {{ deletedTasks().length }} 个已删除 · {{ archivedTasks().length }} 个已归档
                </p>
              </div>
            </div>
            <button (click)="close.emit()" class="text-stone-400 hover:text-stone-600 dark:hover:text-stone-300 p-1">
              <svg xmlns="http://www.w3.org/2000/svg" class="h-5 w-5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M6 18L18 6M6 6l12 12" />
              </svg>
            </button>
          </div>
          
          <!-- 切换标签 -->
          <div class="flex border-b border-stone-100 dark:border-stone-700">
            <button 
              (click)="activeTab.set('deleted')"
              class="flex-1 py-2.5 text-sm font-medium transition-colors"
              [class.text-stone-800]="activeTab() === 'deleted'"
              [class.dark:text-stone-200]="activeTab() === 'deleted'"
              [class.border-b-2]="activeTab() === 'deleted'"
              [class.border-stone-800]="activeTab() === 'deleted'"
              [class.dark:border-stone-200]="activeTab() === 'deleted'"
              [class.text-stone-400]="activeTab() !== 'deleted'">
              已删除 ({{ deletedTasks().length }})
            </button>
            <button 
              (click)="activeTab.set('archived')"
              class="flex-1 py-2.5 text-sm font-medium transition-colors"
              [class.text-violet-700]="activeTab() === 'archived'"
              [class.dark:text-violet-400]="activeTab() === 'archived'"
              [class.border-b-2]="activeTab() === 'archived'"
              [class.border-violet-600]="activeTab() === 'archived'"
              [class.dark:border-violet-500]="activeTab() === 'archived'"
              [class.text-stone-400]="activeTab() !== 'archived'">
              已归档 ({{ archivedTasks().length }})
            </button>
          </div>
          
          <!-- 任务列表 -->
          <div class="flex-1 overflow-y-auto px-5 py-3">
            <!-- 已删除任务 -->
            @if (activeTab() === 'deleted') {
              @if (deletedTasks().length === 0) {
                <div class="text-center py-8">
                  <div class="w-16 h-16 mx-auto mb-4 rounded-full bg-stone-50 dark:bg-stone-800 flex items-center justify-center">
                    <svg class="w-8 h-8 text-stone-300 dark:text-stone-600" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                      <path stroke-linecap="round" stroke-linejoin="round" stroke-width="1.5" d="M9 12l2 2 4-4m6 2a9 9 0 11-18 0 9 9 0 0118 0z" />
                    </svg>
                  </div>
                  <p class="text-stone-400 dark:text-stone-500 text-sm">回收站是空的</p>
                  <p class="text-stone-300 dark:text-stone-600 text-xs mt-1">删除的任务将在此显示</p>
                </div>
              } @else {
                <ul class="space-y-2">
                  @for (task of deletedTasks(); track task.id) {
                    <li class="p-3 bg-stone-50 dark:bg-stone-800 rounded-lg border border-stone-100 dark:border-stone-700 hover:border-stone-200 dark:hover:border-stone-600 transition-all">
                      <div class="flex items-start justify-between gap-3">
                        <div class="flex-1 min-w-0">
                          <div class="flex items-center gap-2 mb-1">
                            <span class="font-medium text-stone-800 dark:text-stone-100 text-sm truncate">{{ task.title }}</span>
                            @if (task.shortId) {
                              <span class="text-[9px] font-mono text-stone-400 dark:text-stone-500 bg-stone-100 dark:bg-stone-700 px-1 rounded">{{ task.shortId }}</span>
                            }
                          </div>
                          <p class="text-xs text-stone-500 truncate">{{ task.content || '无内容' }}</p>
                          <div class="flex items-center gap-2 mt-1">
                            <span class="text-[10px] text-stone-400">
                              删除于 {{ formatDeletedAt(task.deletedAt) }}
                            </span>
                            @if (hasChildren(task.id)) {
                              <span class="text-[10px] text-amber-600 bg-amber-50 px-1.5 rounded">
                                含 {{ getChildCount(task.id) }} 个子任务
                              </span>
                            }
                          </div>
                        </div>
                        <div class="flex gap-1 flex-shrink-0">
                          <button 
                            (click)="restoreTask(task)"
                            class="px-2 py-1 bg-emerald-50 dark:bg-emerald-900/30 hover:bg-emerald-100 dark:hover:bg-emerald-800/50 text-emerald-700 dark:text-emerald-300 text-[10px] font-medium rounded transition-all"
                            title="恢复任务">
                            恢复
                          </button>
                          <button 
                            (click)="confirmPermanentDelete(task)"
                            class="px-2 py-1 bg-red-50 dark:bg-red-900/30 hover:bg-red-100 dark:hover:bg-red-800/50 text-red-600 dark:text-red-400 text-[10px] font-medium rounded transition-all"
                            title="永久删除">
                            删除
                          </button>
                        </div>
                      </div>
                      @if (restorePlanFor(task.id); as plan) {
                        @if (plan.kind === 'structure') {
                        <div class="mt-3 border-t border-stone-200 pt-3 dark:border-stone-700" data-testid="trash-structure-plan">
                          <p class="text-sm font-medium text-stone-800 dark:text-stone-100">恢复原结构</p>
                          <p class="mt-1 text-xs text-stone-600 dark:text-stone-300">
                            {{ plan.taskTitles.length }} 个任务 · {{ plan.connectionCount }} 条关联
                          </p>
                          <ul class="mt-1 max-h-24 overflow-y-auto text-xs text-stone-600 dark:text-stone-300">
                            @for (title of plan.taskTitles; track $index) {
                              <li class="truncate">{{ title }}</li>
                            }
                          </ul>
                          <div class="mt-2 flex flex-wrap gap-2">
                            <button type="button" class="min-h-11 rounded px-3 text-sm text-emerald-700 dark:text-emerald-300"
                              (click)="confirmStructureRestore(task, plan.operationId)">确认恢复</button>
                            @if (plan.canRestoreTaskOnly) {
                              <button type="button" class="min-h-11 rounded px-3 text-sm text-stone-700 dark:text-stone-200"
                                (click)="confirmStandaloneRestore(task)">仅恢复任务</button>
                            }
                            <button type="button" class="min-h-11 rounded px-3 text-sm text-stone-600 dark:text-stone-300"
                              (click)="restorePlan.set(null)">取消</button>
                          </div>
                        </div>
                        } @else {
                          <div class="mt-3 border-t border-stone-200 pt-3 dark:border-stone-700" data-testid="trash-standalone-plan">
                            <p class="text-xs text-stone-600 dark:text-stone-300">
                              {{ plan.operationId ? '原结构已变更。任务将回到待分配，子任务保留当前位置。' : '原结构信息缺失，任务可恢复到待分配。' }}
                            </p>
                            <div class="mt-2 flex flex-wrap gap-2">
                              <button type="button" class="min-h-11 rounded px-3 text-sm text-emerald-700 dark:text-emerald-300"
                                (click)="confirmStandaloneRestore(task)">仅恢复任务</button>
                              <button type="button" class="min-h-11 rounded px-3 text-sm text-stone-600 dark:text-stone-300"
                                (click)="restorePlan.set(null)">取消</button>
                            </div>
                          </div>
                        }
                      }
                    </li>
                  }
                </ul>
              }
            }
            
            <!-- 已归档任务 -->
            @if (activeTab() === 'archived') {
              @if (archivedTasks().length === 0) {
                <div class="text-center py-8">
                  <div class="w-16 h-16 mx-auto mb-4 rounded-full bg-violet-50 dark:bg-violet-900/30 flex items-center justify-center">
                    <svg class="w-8 h-8 text-violet-300 dark:text-violet-500" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                      <path stroke-linecap="round" stroke-linejoin="round" stroke-width="1.5" d="M5 8h14M5 8a2 2 0 110-4h14a2 2 0 110 4M5 8v10a2 2 0 002 2h10a2 2 0 002-2V8m-9 4h4" />
                    </svg>
                  </div>
                  <p class="text-stone-400 dark:text-stone-500 text-sm">没有归档任务</p>
                  <p class="text-stone-300 dark:text-stone-600 text-xs mt-1">归档的任务将在此显示</p>
                </div>
              } @else {
                <ul class="space-y-2">
                  @for (task of archivedTasks(); track task.id) {
                    <li class="p-3 bg-violet-50/50 dark:bg-violet-900/20 rounded-lg border border-violet-100 dark:border-violet-800/50 hover:border-violet-200 dark:hover:border-violet-700 transition-all">
                      <div class="flex items-start justify-between gap-3">
                        <div class="flex-1 min-w-0">
                          <div class="flex items-center gap-2 mb-1">
                            <span class="font-medium text-stone-800 dark:text-stone-100 text-sm truncate">{{ task.title }}</span>
                            @if (task.shortId) {
                              <span class="text-[9px] font-mono text-violet-400 dark:text-violet-300 bg-violet-100 dark:bg-violet-900/50 px-1 rounded">{{ task.shortId }}</span>
                            }
                          </div>
                          <p class="text-xs text-stone-500 dark:text-stone-400 truncate">{{ task.content || '无内容' }}</p>
                          <div class="flex items-center gap-2 mt-1">
                            <span class="text-[10px] text-violet-500 dark:text-violet-400">
                              <svg class="w-3 h-3 inline-block mr-0.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2">
                                <path stroke-linecap="round" stroke-linejoin="round" d="M5 8h14M5 8a2 2 0 110-4h14a2 2 0 110 4M5 8v10a2 2 0 002 2h10a2 2 0 002-2V8m-9 4h4" />
                              </svg>
                              已归档
                            </span>
                            @if (hasChildren(task.id)) {
                              <span class="text-[10px] text-amber-600 bg-amber-50 px-1.5 rounded">
                                含 {{ getChildCount(task.id) }} 个子任务
                              </span>
                            }
                          </div>
                        </div>
                        <div class="flex gap-1 flex-shrink-0">
                          <button 
                            (click)="unarchiveTask(task)"
                            class="px-2 py-1 bg-violet-100 dark:bg-violet-900/50 hover:bg-violet-200 dark:hover:bg-violet-800/50 text-violet-700 dark:text-violet-300 text-[10px] font-medium rounded transition-all"
                            title="取消归档">
                            取消归档
                          </button>
                        </div>
                      </div>
                    </li>
                  }
                </ul>
              }
            }
          </div>
          
          <!-- 底部操作栏 -->
          <div class="px-5 py-3 border-t border-stone-100 dark:border-stone-700 flex justify-between items-center flex-shrink-0 bg-stone-50/50 dark:bg-stone-800/50">
            @if (activeTab() === 'deleted') {
              <p class="text-[10px] text-stone-400 dark:text-stone-500">
                清空回收站
              </p>
            }
          </div>
        </div>
      </div>
      
      <!-- 确认永久删除对话框 -->
      @if (confirmDeleteTask()) {
        <div class="fixed inset-0 z-[60] flex items-center justify-center bg-black/50 backdrop-blur-sm animate-fade-in"
             (click)="cancelPermanentDelete()">
          <div class="bg-white dark:bg-stone-900 rounded-xl shadow-2xl border border-stone-200 dark:border-stone-700 p-5 w-80 mx-4 animate-scale-in"
               (click)="$event.stopPropagation()">
            <div class="flex items-center gap-3 mb-3">
              <div class="w-10 h-10 rounded-full bg-red-100 dark:bg-red-900/50 flex items-center justify-center">
                <svg class="w-5 h-5 text-red-500 dark:text-red-400" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2">
                  <path stroke-linecap="round" stroke-linejoin="round" d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-3L13.732 4c-.77-1.333-2.694-1.333-3.464 0L3.34 16c-.77 1.333.192 3 1.732 3z" />
                </svg>
              </div>
              <div>
                <h4 class="font-bold text-stone-800 dark:text-stone-100">永久删除</h4>
                <p class="text-xs text-stone-500 dark:text-stone-400">此操作不可撤销</p>
              </div>
            </div>
            <p class="text-sm text-stone-600 dark:text-stone-300 mb-4">
              确定永久删除 "<span class="font-medium">{{ confirmDeleteTask()?.title }}</span>" 吗？
              @if (hasChildren(confirmDeleteTask()!.id)) {
                <span class="text-amber-600">其 {{ getChildCount(confirmDeleteTask()!.id) }} 个子任务也将被删除。</span>
              }
            </p>
            <div class="flex gap-2">
              <button 
                (click)="cancelPermanentDelete()"
                class="flex-1 px-3 py-2 bg-stone-100 dark:bg-stone-800 hover:bg-stone-200 dark:hover:bg-stone-700 text-stone-700 dark:text-stone-300 text-sm font-medium rounded-lg transition-all">
                取消
              </button>
              <button 
                (click)="executePermanentDelete()"
                class="flex-1 px-3 py-2 bg-red-500 hover:bg-red-600 text-white text-sm font-medium rounded-lg transition-all">
                永久删除
              </button>
            </div>
          </div>
        </div>
      }
      
      <!-- 确认清空回收站对话框 -->
      @if (showEmptyConfirm()) {
        <div class="fixed inset-0 z-[60] flex items-center justify-center bg-black/50 backdrop-blur-sm animate-fade-in"
             (click)="showEmptyConfirm.set(false)">
          <div class="bg-white dark:bg-stone-900 rounded-xl shadow-2xl border border-stone-200 dark:border-stone-700 p-5 w-80 mx-4 animate-scale-in"
               (click)="$event.stopPropagation()">
            <div class="flex items-center gap-3 mb-3">
              <div class="w-10 h-10 rounded-full bg-red-100 dark:bg-red-900/50 flex items-center justify-center">
                <svg class="w-5 h-5 text-red-500 dark:text-red-400" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2">
                  <path stroke-linecap="round" stroke-linejoin="round" d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16" />
                </svg>
              </div>
              <div>
                <h4 class="font-bold text-stone-800 dark:text-stone-100">清空回收站</h4>
                <p class="text-xs text-stone-500 dark:text-stone-400">此操作不可撤销</p>
              </div>
            </div>
            <p class="text-sm text-stone-600 dark:text-stone-300 mb-4">
              确定永久删除回收站中的所有 {{ deletedTasks().length }} 个任务吗？
            </p>
            <div class="flex gap-2">
              <button 
                (click)="showEmptyConfirm.set(false)"
                class="flex-1 px-3 py-2 bg-stone-100 dark:bg-stone-800 hover:bg-stone-200 dark:hover:bg-stone-700 text-stone-700 dark:text-stone-300 text-sm font-medium rounded-lg transition-all">
                取消
              </button>
              <button 
                (click)="executeEmptyTrash()"
                class="flex-1 px-3 py-2 bg-red-500 hover:bg-red-600 text-white text-sm font-medium rounded-lg transition-all">
                全部删除
              </button>
            </div>
          </div>
        </div>
      }
    }
  `
})
export class TrashModalComponent {
  @Input() show = false;
  @Input() projectOwner: ProjectUiOwner | null = null;
  @Input() canPublishUi: () => boolean = () => false;
  @Output() close = new EventEmitter<void>();
  
  private readonly injector = inject(Injector);
  private readonly projectState = inject(ProjectStateService);
  private toast = inject(ToastService);

  private get taskOpsAdapter(): TaskOperationAdapterService {
    return this.injector.get(TaskOperationAdapterService);
  }

  private captureOwner(taskId?: string): { owner: ProjectUiOwner; canPublishUi: () => boolean } | null {
    const owner = this.projectOwner;
    const canPublishUi = this.canPublishUi;
    const activeProject = this.projectState.activeProject();
    if (!owner || !activeProject || !this.isOwnerCurrent(owner, canPublishUi)) return null;
    if (taskId && !activeProject.tasks.some(task => task.id === taskId)) return null;
    return { owner, canPublishUi };
  }

  private isOwnerCurrent(owner: ProjectUiOwner, canPublishUi: () => boolean): boolean {
    return this.projectOwner === owner
      && this.canPublishUi === canPublishUi
      && this.projectState.activeProject()?.id === owner.projectId
      && canPublishUi();
  }
  
  // 当前激活的标签页
  activeTab = signal<'deleted' | 'archived'>('deleted');
  
  // 确认删除状态
  confirmDeleteTask = signal<Task | null>(null);
  showEmptyConfirm = signal(false);
  
  // 从配置读取自动清理天数
  readonly autoCleanupDays = TRASH_CONFIG.AUTO_CLEANUP_DAYS;
  
  // 已删除任务列表
  deletedTasks = computed(() => this.projectState.deletedTasks());
  
  // 已归档任务列表（当前项目中状态为 archived 的任务）
  archivedTasks = computed(() => 
    this.projectState.tasks().filter(t => t.status === 'archived' && !t.deletedAt)
  );

  private readonly childCountByTaskId = computed(() => {
    return this.buildChildCountByTaskId(this.projectState.tasks());
  });
  
  /**
   * 格式化删除时间
   */
  formatDeletedAt(deletedAt: string | null | undefined): string {
    if (!deletedAt) return '未知时间';
    
    const date = new Date(deletedAt);
    const now = new Date();
    const diffMs = now.getTime() - date.getTime();
    const diffDays = Math.floor(diffMs / (1000 * 60 * 60 * 24));
    
    if (diffDays === 0) {
      const diffHours = Math.floor(diffMs / (1000 * 60 * 60));
      if (diffHours === 0) {
        const diffMinutes = Math.floor(diffMs / (1000 * 60));
        return `${diffMinutes} 分钟前`;
      }
      return `${diffHours} 小时前`;
    } else if (diffDays === 1) {
      return '昨天';
    } else if (diffDays < 7) {
      return `${diffDays} 天前`;
    } else {
      return date.toLocaleDateString('zh-CN', { month: 'short', day: 'numeric' });
    }
  }
  
  /**
   * 检查任务是否有子任务
   */
  hasChildren(taskId: string): boolean {
    return (this.childCountByTaskId().get(taskId) ?? 0) > 0;
  }
  
  /**
   * 获取子任务数量（包括已删除的子任务）
   */
  getChildCount(taskId: string): number {
    return this.childCountByTaskId().get(taskId) ?? 0;
  }

  private buildChildCountByTaskId(tasks: Task[]): Map<string, number> {
    const index = this.createChildCountIndex(tasks);
    const processedIds = this.propagateLeafChildCounts(tasks, index);
    this.applyFallbackChildCounts(tasks, index, processedIds);
    return index.childCountByTaskId;
  }

  private createChildCountIndex(tasks: Task[]): TrashChildCountIndex {
    const childIdsByParent = new Map<string, string[]>();
    const parentIdByTaskId = new Map<string, string | null>();
    const remainingChildrenByTaskId = new Map<string, number>();
    const childCountByTaskId = new Map<string, number>();

    for (const task of tasks) {
      parentIdByTaskId.set(task.id, task.parentId);
      childCountByTaskId.set(task.id, 0);
    }

    for (const task of tasks) {
      if (!task.parentId || !parentIdByTaskId.has(task.parentId)) continue;

      const childIds = childIdsByParent.get(task.parentId) ?? [];
      childIds.push(task.id);
      childIdsByParent.set(task.parentId, childIds);
    }

    for (const task of tasks) {
      remainingChildrenByTaskId.set(task.id, childIdsByParent.get(task.id)?.length ?? 0);
    }

    return {
      childIdsByParent,
      parentIdByTaskId,
      remainingChildrenByTaskId,
      childCountByTaskId,
    };
  }

  private propagateLeafChildCounts(tasks: Task[], index: TrashChildCountIndex): Set<string> {
    const stack = tasks
      .filter(task => (index.remainingChildrenByTaskId.get(task.id) ?? 0) === 0)
      .map(task => task.id);
    const processedIds = new Set<string>();

    while (stack.length > 0) {
      const taskId = stack.pop();
      if (!taskId || processedIds.has(taskId)) continue;

      processedIds.add(taskId);
      const parentId = index.parentIdByTaskId.get(taskId);
      if (!parentId || !index.parentIdByTaskId.has(parentId)) continue;

      index.childCountByTaskId.set(
        parentId,
        (index.childCountByTaskId.get(parentId) ?? 0) + 1 + (index.childCountByTaskId.get(taskId) ?? 0)
      );
      const remainingChildren = (index.remainingChildrenByTaskId.get(parentId) ?? 0) - 1;
      index.remainingChildrenByTaskId.set(parentId, remainingChildren);
      if (remainingChildren === 0) {
        stack.push(parentId);
      }
    }

    return processedIds;
  }

  private applyFallbackChildCounts(
    tasks: Task[],
    index: TrashChildCountIndex,
    processedIds: Set<string>
  ): void {
    for (const task of tasks) {
      if (processedIds.has(task.id)) continue;

      index.childCountByTaskId.set(
        task.id,
        Math.max(
          index.childCountByTaskId.get(task.id) ?? 0,
          this.countDescendantsBounded(task.id, index.childIdsByParent)
        )
      );
    }
  }

  private countDescendantsBounded(rootId: string, childIdsByParent: Map<string, string[]>): number {
    const visitedIds = new Set<string>([rootId]);
    const stack = (childIdsByParent.get(rootId) ?? []).map(childId => ({
      taskId: childId,
      depth: 1,
    }));
    let count = 0;

    while (stack.length > 0) {
      const frame = stack.pop();
      if (!frame || visitedIds.has(frame.taskId)) continue;

      visitedIds.add(frame.taskId);
      count++;
      if (frame.depth >= FLOATING_TREE_CONFIG.MAX_SUBTREE_DEPTH) continue;

      for (const childId of childIdsByParent.get(frame.taskId) ?? []) {
        stack.push({ taskId: childId, depth: frame.depth + 1 });
      }
    }

    return count;
  }
  
  /**
   * 恢复任务
   */
  readonly pendingActionKeys = signal<ReadonlySet<string>>(new Set<string>());
  private readonly pendingActionTokens = new Map<string, symbol>();
  private readonly pendingResourceActions = new Map<string, symbol>();
  readonly confirmDeleteKey = signal<string | null>(null);

  private resourceActionKey(owner: ProjectUiOwner, resource: string): string {
    return `${owner.projectId}\u0000${owner.generation}\u0000${resource}`;
  }

  private runOwnerAction(
    keys: string | readonly string[],
    owner: ProjectUiOwner,
    canPublishUi: () => boolean,
    action: () => Promise<void>,
  ): Promise<void> {
    const leaseKeys = (typeof keys === 'string' ? [keys] : keys)
      .map(key => `${owner.projectId}\u0000${owner.generation}\u0000${key}`);
    if (leaseKeys.some(key => this.pendingActionTokens.has(key))) return Promise.resolve();
    const token = Symbol(leaseKeys[0]);
    for (const key of leaseKeys) this.pendingActionTokens.set(key, token);
    this.pendingActionKeys.update(current => new Set([...current, ...leaseKeys]));
    return action().finally(() => {
      for (const key of leaseKeys) {
        if (this.pendingActionTokens.get(key) !== token) continue;
        this.pendingActionTokens.delete(key);
      }
      this.pendingActionKeys.update(current => {
        const next = new Set(current);
        for (const key of leaseKeys) next.delete(key);
        return next;
      });
    });
  }

  private runResourceAction(
    owner: ProjectUiOwner,
    resource: string,
    canPublishUi: () => boolean,
    action: () => Promise<void>,
  ): Promise<void> {
    const resourceKey = this.resourceActionKey(owner, resource);
    if (this.pendingResourceActions.has(resourceKey)) return Promise.resolve();
    const operation = Symbol(resourceKey);
    this.pendingResourceActions.set(resourceKey, operation);
    return this.runOwnerAction(`resource:${resource}`, owner, canPublishUi, action)
      .finally(() => {
        if (this.pendingResourceActions.get(resourceKey) === operation) {
          this.pendingResourceActions.delete(resourceKey);
        }
      });
  }

  private isProjectBarrierPending(owner: ProjectUiOwner): boolean {
    return this.pendingResourceActions.has(this.resourceActionKey(owner, 'trash'));
  }

  private confirmKeyFor(owner: ProjectUiOwner, task: Task): string {
    return this.resourceActionKey(owner, `confirm:${task.id}`);
  }

  /**
   * 恢复任务
   */
  readonly restorePlan = signal<{
    taskId: string;
    owner: ProjectUiOwner;
    canPublishUi: () => boolean;
    preview: Extract<TrashRestorePreview, { kind: 'structure' | 'standalone' }>;
  } | null>(null);

  restorePlanFor(taskId: string) {
    const plan = this.restorePlan();
    return plan?.taskId === taskId && this.isOwnerCurrent(plan.owner, plan.canPublishUi)
      ? plan.preview : null;
  }

  async restoreTask(task: Task): Promise<void> {
    const captured = this.captureOwner(task.id);
    if (!captured || this.isProjectBarrierPending(captured.owner)) return;
    this.restorePlan.set(null);
    const decision: { plan?: Extract<TrashRestorePreview, { kind: 'structure' | 'standalone' }> } = {};
    await this.runResourceAction(captured.owner, `task:${task.id}`, captured.canPublishUi, async () => {
      try {
        const preview = await this.taskOpsAdapter.previewRestoreTask(task.id);
        if (!this.isOwnerCurrent(captured.owner, captured.canPublishUi)) return;
        if (preview.kind === 'structure' || preview.kind === 'standalone') {
          decision.plan = preview;
        } else if (preview.kind === 'legacy') {
          await this.applyReviewedRestore(task, captured, null);
        } else if (preview.reason === 'missing-deleted-meta') {
          this.toast.warning('无法恢复任务', '原始结构信息缺失，任务仍保留在回收站中。');
        } else {
          this.toast.warning('无法恢复原结构', '结构已变更或暂时无法读取恢复凭证。');
        }
      } catch {
        if (this.isOwnerCurrent(captured.owner, captured.canPublishUi)) {
          this.toast.warning('恢复失败', '暂时无法读取恢复计划，请重试。');
        }
      }
    });
    if (decision.plan && this.isOwnerCurrent(captured.owner, captured.canPublishUi)) {
      this.restorePlan.set({ taskId: task.id, ...captured, preview: decision.plan });
    }
  }

  async confirmStructureRestore(task: Task, operationId: string): Promise<void> {
    const captured = this.captureOwner(task.id);
    const plan = this.restorePlanFor(task.id);
    if (!captured || this.isProjectBarrierPending(captured.owner)
      || plan?.kind !== 'structure' || plan.operationId !== operationId) return;
    await this.runResourceAction(captured.owner, `task:${task.id}`, captured.canPublishUi, async () => {
      this.restorePlan.set(null);
      await this.applyReviewedRestore(task, captured, operationId);
    });
  }

  async confirmStandaloneRestore(task: Task): Promise<void> {
    const captured = this.captureOwner(task.id);
    const plan = this.restorePlanFor(task.id);
    if (!captured || this.isProjectBarrierPending(captured.owner) || !plan
      || (plan.kind === 'structure' && !plan.canRestoreTaskOnly)) return;
    await this.runResourceAction(captured.owner, `task:${task.id}`, captured.canPublishUi, async () => {
      this.restorePlan.set(null);
      const restore = plan.operationId === undefined
        ? this.taskOpsAdapter.restoreStandaloneTask(task.id)
        : this.taskOpsAdapter.restoreStandaloneTask(task.id, plan.operationId);
      const restored = await restore.catch(() => false);
      if (!this.isOwnerCurrent(captured.owner, captured.canPublishUi)) return;
      if (restored) this.toast.success('已恢复', `任务 "${task.title}" 已恢复到待分配`);
      else this.toast.warning('恢复失败', '状态已变更或保存失败，请重新核对恢复计划。');
    });
  }

  private async applyReviewedRestore(
    task: Task,
    captured: { owner: ProjectUiOwner; canPublishUi: () => boolean },
    operationId: string | null,
  ): Promise<void> {
    const outcome = await this.taskOpsAdapter.restoreTaskWithOutcome(task.id, operationId)
      .catch((): TaskRestoreOutcome => ({ status: 'operation-failure' }));
    if (!this.isOwnerCurrent(captured.owner, captured.canPublishUi)) return;
    if (outcome.status === 'success') {
      this.toast.success('已恢复', `任务 "${task.title}" 已恢复`);
    } else if (outcome.status === 'structure-recovery-rejected') {
      this.toast.warning('恢复失败', this.restoreRefusalMessage(outcome.reason));
    } else if (outcome.status === 'missing-deleted-meta') {
      this.toast.warning('无法恢复任务', '原始结构信息缺失，任务仍保留在回收站中。');
    } else if (outcome.status === 'operation-failure') {
      this.toast.warning('恢复失败', '任务恢复未保存，请重试。');
    }
  }

  private restoreRefusalMessage(reason?: TrashRestoreRefusal): string {
    switch (reason) {
      case 'connection-postimage-mismatch':
      case 'ambiguous-connection-tombstone':
      case 'connection-identity-mismatch':
      case 'missing-plan-connection':
      case 'missing-connection-endpoint':
      case 'connection-endpoint-missing':
      case 'connection-id-collision':
      case 'external-connection-on-deleted-root':
        return '任务连线已变化，请重新打开恢复计划核对。';
      case 'external-child-under-deleted-root':
      case 'stale-structural-change':
      case 'parent-not-visible':
      case 'parent-not-restored':
      case 'cycle':
      case 'max-depth':
        return '任务层级已变化，请重新打开恢复计划核对。';
      default:
        return '恢复凭证或任务状态已变化，请重新打开恢复计划核对。';
    }
  }

  /**
   * 取消归档任务
   */
  async unarchiveTask(task: Task): Promise<void> {
    const captured = this.captureOwner(task.id);
    if (!captured || this.isProjectBarrierPending(captured.owner)) return;
    await this.runResourceAction(captured.owner, `task:${task.id}`, captured.canPublishUi, async () => {
      try {
        const restored = await this.taskOpsAdapter.updateTaskStatus(task.id, 'active', captured.owner.projectId);
        if (!this.isOwnerCurrent(captured.owner, captured.canPublishUi)) return;
        if (restored) {
          this.toast.success('已取消归档', `任务 "${task.title}" 已恢复到主视图`);
          return;
        }
        this.toast.warning('取消归档失败', '任务状态本地保存失败，请释放浏览器存储空间后重试');
      } catch {
        if (!this.isOwnerCurrent(captured.owner, captured.canPublishUi)) return;
        this.toast.warning('取消归档失败', '任务状态本地保存失败，请释放浏览器存储空间后重试');
      }
    });
  }

  /**
   * 确认永久删除
   */
  confirmPermanentDelete(task: Task) {
    const captured = this.captureOwner(task.id);
    if (!captured) return;
    this.confirmDeleteKey.set(this.confirmKeyFor(captured.owner, task));
    this.confirmDeleteTask.set(task);
  }

  cancelPermanentDelete(): void {
    this.confirmDeleteTask.set(null);
    this.confirmDeleteKey.set(null);
  }

  /**
   * 执行永久删除
   */
  async executePermanentDelete(): Promise<void> {
    const task = this.confirmDeleteTask();
    if (!task) return;
    const captured = this.captureOwner(task.id);
    if (!captured || this.isProjectBarrierPending(captured.owner)) return;
    const confirmKey = this.confirmDeleteKey() ?? this.confirmKeyFor(captured.owner, task);
    await this.runResourceAction(captured.owner, `task:${task.id}`, captured.canPublishUi, async () => {
      const canPublishUi = () => this.isOwnerCurrent(captured.owner, captured.canPublishUi);
      try {
        const outcome = await this.taskOpsAdapter.permanentlyDeleteTaskWithOutcome(task.id, canPublishUi);
        if (!canPublishUi()) return;
        switch (outcome.status) {
          case 'success':
            this.toast.success('已删除', `任务 "${task.title}" 已永久删除`);
            const visibleConfirmTask = this.confirmDeleteTask();
            const visibleConfirmKey = this.confirmDeleteKey()
              ?? (visibleConfirmTask ? this.confirmKeyFor(captured.owner, visibleConfirmTask) : null);
            if (visibleConfirmKey === confirmKey) {
              this.confirmDeleteTask.set(null);
              this.confirmDeleteKey.set(null);
            }
            return;
          case 'blocked':
            return;
          case 'operation-failure':
            this.toast.warning('永久删除未完成', '任务仍保留在回收站中，请稍后重试。');
            return;
        }
      } catch {
        if (!canPublishUi()) return;
        this.toast.warning('永久删除未完成', '任务仍保留在回收站中，请稍后重试。');
      }
    });
  }

  /**
   * 确认清空回收站
   */
  confirmEmptyTrash() {
    if (!this.captureOwner()) return;
    this.showEmptyConfirm.set(true);
  }

  /**
   * 执行清空回收站
   */
  async executeEmptyTrash(): Promise<void> {
    const captured = this.captureOwner();
    if (!captured) return;
    await this.runResourceAction(captured.owner, 'trash', captured.canPublishUi, async () => {
      const canPublishUi = () => this.isOwnerCurrent(captured.owner, captured.canPublishUi);
      try {
        const emptied = await this.taskOpsAdapter.emptyTrash(canPublishUi);
        if (!canPublishUi()) return;
        if (emptied) {
          this.showEmptyConfirm.set(false);
          this.toast.success('已清空', '回收站已清空');
          return;
        }
        this.toast.warning('清空未完成', '回收站内容仍保留，请稍后重试。');
      } catch {
        if (!canPublishUi()) return;
        this.toast.warning('清空未完成', '回收站内容仍保留，请稍后重试。');
      }
    });
  }
}
