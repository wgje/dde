import { Injectable, computed, inject, signal, type Provider } from '@angular/core';
import type { Task, TaskAttentionDraftItem, Attachment } from '../../models';
import { ProjectStateService, type ActiveProjectOwner } from '../../services/project-state.service';
import { TaskOperationAdapterService } from '../../services/task-operation-adapter.service';
import { UiStateService } from '../../services/ui-state.service';
import { UserSessionService } from '../../services/user-session.service';
import { SyncCoordinatorService } from '../../services/sync-coordinator.service';
import { ParkingService } from '../../services/parking.service';
import { DockEngineService } from '../../services/dock-engine.service';
import { SimpleReminderService } from '../../services/simple-reminder.service';
import { ToastService } from '../../services/toast.service';
import { ChangeTrackerService } from '../../services/change-tracker.service';
import { UndoService } from '../../services/undo.service';
import { AttachmentService } from '../../services/attachment.service';
import { LoggerService } from '../../services/logger.service';
import { projectVisibleTaskHierarchy } from '../../utils/task-visible-hierarchy';
import { TEXT_TASK_EDITOR_DRAFT_STORAGE, type TextTaskEditorDraftStorage } from '../features/text/components/text-task-editor-draft-storage.token';
import type { TextTaskEditorDraftRecord } from '../features/text/components/text-task-editor-draft-storage';
import type { StageData } from '../features/text/components/text-view.types';
import { DEMO_TASK_PREVIEW_PROVIDERS, DemoTaskPreviewMemory } from './demo-task-preview.providers';

/**
 * Memory-only dependency surface for mounting the real TextViewComponent.
 *
 * Every effectful collaborator is replaced locally; nothing writes to a root store, IndexedDB,
 * Supabase or the network. Component-level providers inside TextViewComponent (for
 * TextViewTaskOpsService) resolve their dependencies from this same fixture injector, so the real
 * ops service runs against these signals.
 */
@Injectable()
export class DemoTextViewMemory {
  readonly source = inject(DemoTaskPreviewMemory);
  readonly stageFilter = signal<'all' | number>('all');
  readonly rootFilter = signal('all');
  readonly unassignedOpen = signal(true);
  readonly unfinishedOpen = signal(true);
  readonly isMobile = signal(false);
  readonly activeView = signal<'text' | 'flow'>('text');
  readonly calls: { op: string; args: unknown[] }[] = [];
  /** When true, title/content writes never settle, so the editor keeps a persisted draft. */
  holdFieldWrites = false;

  readonly tasks = computed<Task[]>(() => [this.source.task(), ...this.source.additionalTasks()]);
  readonly visibleTasks = computed(() => this.tasks().filter(task => !task.deletedAt && task.status !== 'archived'));
  readonly displayTasks = computed(() => projectVisibleTaskHierarchy(this.tasks()));
  readonly stages = computed<StageData[]>(() => {
    const groups = new Map<number, Task[]>();
    for (const task of this.displayTasks()) {
      if (task.stage === null) continue;
      const list = groups.get(task.stage) ?? [];
      list.push(task);
      groups.set(task.stage, list);
    }
    return [...groups].sort(([a], [b]) => a - b)
      .map(([stageNumber, tasks]) => ({ stageNumber, tasks: [...tasks].sort((a, b) => a.order - b.order) }));
  });
  readonly roots = computed(() => this.displayTasks().filter(task => task.stage === 1).sort((a, b) => a.rank - b.rank));
  readonly unfinished = computed(() => this.visibleTasks().flatMap(task => task.content.split('\n').flatMap((text, index) =>
    text.startsWith('- [ ] ') ? [{ taskId: task.id, taskDisplayId: task.displayId, todoIndex: index, text: text.slice(6) }] : [])));

  patch(taskId: string, fields: Partial<Task>, op = 'patch'): Promise<boolean> {
    this.calls.push({ op, args: [taskId, fields] });
    return this.source.patch(taskId, fields);
  }
  record(op: string, args: unknown[]): void { this.calls.push({ op, args }); }
  takeCalls(op: string): unknown[][] { return this.calls.filter(call => call.op === op).map(call => call.args); }
  clearCalls(): void { this.calls.splice(0, this.calls.length); }
}

function draftKey(scope: { userId: string | null; projectId: string | null; taskId: string }): string {
  return JSON.stringify(scope);
}

function createDraftStorage(memory: DemoTaskPreviewMemory): TextTaskEditorDraftStorage {
  return {
    read: scope => { const record = memory.drafts.get(draftKey(scope)); return record ? structuredClone(record) : null; },
    write(scope, field, value) {
      const record: TextTaskEditorDraftRecord = { ...scope, ...(memory.drafts.get(draftKey(scope)) ?? {}), updatedAt: new Date().toISOString() };
      if (field === 'attentionRows') record.attentionRows = structuredClone(value as TaskAttentionDraftItem[]);
      else if (field === 'cognitiveLoad') record.cognitiveLoad = value === 'high' || value === 'low' ? value : '';
      else record[field] = value as string;
      memory.drafts.set(draftKey(scope), record);
    },
    clear(scope, field) { const record = memory.drafts.get(draftKey(scope)); if (record) delete record[field]; },
  };
}

export const DEMO_TEXT_VIEW_PROVIDERS: Provider[] = [
  ...DEMO_TASK_PREVIEW_PROVIDERS,
  DemoTextViewMemory,
  { provide: TEXT_TASK_EDITOR_DRAFT_STORAGE, useFactory: () => createDraftStorage(inject(DemoTaskPreviewMemory)) },
  { provide: UiStateService, useFactory: () => {
    const memory = inject(DemoTextViewMemory);
    return {
      activeView: memory.activeView, isMobile: memory.isMobile,
      stageFilter: memory.stageFilter, stageViewRootFilter: memory.rootFilter,
      isTextUnassignedOpen: memory.unassignedOpen, isTextUnfinishedOpen: memory.unfinishedOpen,
      hasTextUnassignedOpenPreference: () => true, hasTextUnfinishedOpenPreference: () => true,
      isTextSidebarVisible: () => false, markEditing: () => {},
      setStageFilter: (value: 'all' | number) => memory.stageFilter.set(value),
      toggleTextUnassignedOpen: () => memory.unassignedOpen.update(value => !value),
      toggleTextUnfinishedOpen: () => memory.unfinishedOpen.update(value => !value),
      setTextUnassignedOpen: (value: boolean) => memory.unassignedOpen.set(value),
    };
  } },
  { provide: ProjectStateService, useFactory: () => {
    const memory = inject(DemoTextViewMemory);
    const source = memory.source;
    return {
      activeProjectId: () => source.projectId,
      captureActiveProjectOwner: (): ActiveProjectOwner => ({ projectId: source.projectId, generation: 1 }),
      isActiveProjectOwnerCurrent: (owner: ActiveProjectOwner) => owner.projectId === source.projectId && owner.generation === 1,
      registerBeforeActiveProjectChange: () => () => {},
      tasks: memory.tasks, visibleTasks: memory.visibleTasks, displayTasks: memory.displayTasks,
      stages: memory.stages, allStage1Tasks: memory.roots, rootTasks: memory.roots,
      unassignedTasks: computed(() => memory.visibleTasks().filter(task => task.stage === null)),
      unfinishedItems: memory.unfinished,
      getTask: (id: string) => source.getTask(id),
      getTaskConnections: (id: string) => {
        const task = source.getTask(id);
        return {
          outgoing: memory.tasks().filter(candidate => candidate.parentId === id)
            .map(candidate => ({ targetId: candidate.id, targetTask: candidate, description: '后续任务' })),
          incoming: task?.parentId
            ? [{ sourceId: task.parentId, sourceTask: source.getTask(task.parentId) ?? undefined, description: '上级任务' }]
            : [],
        };
      },
      compressDisplayId: (id: string) => id,
    };
  } },
  { provide: TaskOperationAdapterService, useFactory: () => {
    const memory = inject(DemoTextViewMemory);
    const source = memory.source;
    const held = () => new Promise<boolean>(() => {});
    return {
      addTaskForUiOwner: async (title: string, content: string, stage: number | null, parentId: string | null, sibling: boolean) => {
        memory.record('addTask', [stage, parentId, sibling]);
        const parent = parentId ? source.getTask(parentId) : null;
        const created: Task = {
          ...source.task(), id: crypto.randomUUID(), title: title || '新任务', content,
          stage: stage ?? parent?.stage ?? null, parentId: parentId ?? null,
          order: source.additionalTasks().length + 2, rank: source.additionalTasks().length + 2,
          displayId: '?', status: 'active', x: 0, y: 0, deletedAt: null,
        };
        source.additionalTasks.update(tasks => [...tasks, created]);
        return { ok: true as const, value: created.id };
      },
      repairMissingStageOneForUiOwner: async () => { memory.record('repairStageOne', []); return true; },
      moveTaskToStage: async (id: string, stage: number | null, beforeTaskId?: string, parentId?: string | null) => {
        memory.record('moveTaskToStage', [id, stage, beforeTaskId, parentId]);
        await source.patch(id, { stage, ...(parentId === undefined ? {} : { parentId }) });
        return { ok: true as const, value: undefined };
      },
      updateTaskStatus: (id: string, status: Task['status']) => source.setStatus(id, status),
      updateTaskTitle: (id: string, title: string) => memory.holdFieldWrites ? held() : source.patch(id, { title }),
      updateTaskContent: (id: string, content: string) => memory.holdFieldWrites ? held() : source.patch(id, { content }),
      updateTaskDraft: (id: string, fields: Partial<Task>) => memory.holdFieldWrites && ('title' in fields || 'content' in fields)
        ? held() : source.patch(id, fields),
      updateTaskExpectedMinutes: (id: string, expected_minutes: number | null) => source.patch(id, { expected_minutes }),
      updateTaskWaitMinutes: (id: string, wait_minutes: number | null) => source.patch(id, { wait_minutes }),
      updateTaskCognitiveLoad: (id: string, cognitive_load: 'high' | 'low' | null) => source.patch(id, { cognitive_load }),
      updateTaskAttachments: (id: string, attachments: Attachment[]) => source.patch(id, { attachments }),
      updateTaskAttentionItems: (id: string, rows: TaskAttentionDraftItem[]) => {
        const date = new Date().toISOString();
        return source.patch(id, { attentionMeta: { items: rows.map(row => ({ id: row.id ?? crypto.randomUUID(), text: row.text,
          level: row.level ?? 'info', done: row.done ?? false, createdAt: row.createdAt ?? date, updatedAt: date })) } });
      },
      addTodoItem: (id: string, text: string) => source.patch(id, { content: `${source.getTask(id)?.content ?? ''}\n- [ ] ${text}` }),
      deleteTask: async (id: string) => { source.remove(id); return true; },
      deleteTaskKeepChildren: async (id: string) => { source.remove(id); return true; },
      core: { completeUnfinishedItem: async () => true },
    };
  } },
  { provide: UserSessionService, useFactory: () => {
    const source = inject(DemoTaskPreviewMemory);
    return { currentUserId: () => source.userId, isHintOnlyStartupPlaceholderVisible: () => false };
  } },
  { provide: SyncCoordinatorService, useValue: { isLoadingRemote: () => false } },
  { provide: ParkingService, useFactory: () => {
    const source = inject(DemoTaskPreviewMemory);
    return { parkTask: async (id: string) => { source.park(id); return true; } };
  } },
  { provide: DockEngineService, useFactory: () => {
    const source = inject(DemoTaskPreviewMemory);
    return { dockedTaskIds: source.dockedTaskIds, focusingEntry: signal(null),
      dockTask: async (id: string) => { source.dockedTaskIds.update(ids => new Set([...ids, id])); return true; } };
  } },
  { provide: SimpleReminderService, useValue: { setReminder: async () => true, cancelReminder: async () => true } },
  { provide: ToastService, useFactory: () => {
    const source = inject(DemoTaskPreviewMemory);
    const show = (message: string) => source.message.set(message);
    return { info: show, warning: show, success: show, error: show };
  } },
  { provide: ChangeTrackerService, useValue: { lockTaskField: () => {}, unlockTaskField: () => {} } },
  { provide: UndoService, useFactory: () => ({ appliedReplay: signal(null) }) },
  { provide: AttachmentService, useValue: { uploadFile: async () => ({ success: false, error: 'preview does not upload' }),
    markAsDeleted: (attachment: Attachment) => ({ ...attachment, deletedAt: new Date().toISOString() }) } },
  { provide: LoggerService, useFactory: () => { const logger = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {}, category: () => logger }; return logger; } },
];
