import { Component, signal, Output, EventEmitter, computed, ChangeDetectionStrategy, inject, Input } from '@angular/core';
import { CommonModule } from '@angular/common';
import type { Connection, Project, Task } from '../../../models';
import { ConflictTaskDiffComponent, getSelectableConflictTaskIds, TaskResolutionMap } from '../components/conflict-task-diff.component';
import { ConflictAutoResolverService } from '../../../services/conflict-auto-resolver.service';
import { type ConflictResolutionPlan, type ConnectionResolutionChoice, type TaskResolutionChoice } from '../../../services/conflict-resolution.types';
import type { OperationConflictRecord } from '../../../services/conflict-storage.helpers';

type ConflictAction = 'local' | 'remote' | 'merge' | 'plan';

type ConflictModalData = {
  localProject: Project;
  remoteProject: Project;
  projectId: string;
  /** 当前 remoteProject 是否为本轮冲突新鲜获取；缺省为未确认，不能用于自动建议。 */
  remoteSnapshotFresh?: boolean;
  operationConflicts?: OperationConflictRecord[];
};

/** Stable UI identity from fields the modal actually receives; never invents a conflictedAt. */
function buildConflictModalIdentity(value: ConflictModalData | null): string {
  if (!value) return '';
  const projectPart = (project: Project | null | undefined): string => {
    if (!project) return '';
    const tasks = [...project.tasks]
      .map(task => `${task.id}@${task.updatedAt ?? ''}`)
      .sort()
      .join(',');
    const connections = [...project.connections]
      .map(connection => `${connection.id}@${connection.updatedAt ?? ''}`)
      .sort()
      .join(',');
    return [project.id, project.version ?? '', project.updatedAt ?? '', tasks, connections].join('|');
  };
  const operations = [...(value.operationConflicts ?? [])]
    .map(conflict => [
      conflict.entityType,
      conflict.entityId,
      conflict.operationId ?? '',
      conflict.actionType,
      conflict.conflictedAt ?? '',
    ].join('@'))
    .sort()
    .join(',');
  const source = [
    value.projectId,
    projectPart(value.localProject),
    projectPart(value.remoteProject),
    operations,
    value.remoteSnapshotFresh === true ? 'fresh' : 'stale',
  ].join('#');
  let hash = 2166136261;
  for (let index = 0; index < source.length; index += 1) {
    hash ^= source.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return `${value.projectId}:${(hash >>> 0).toString(16)}`;
}

interface OperationConflictSummary {
  id: string;
  actionLabel: string;
  reasonLabel: string;
  localSummary: string;
  /** 当前云端快照命中该实体时显示；否则不冒充当前云端。 */
  remoteSummary?: string;
  /** 该次失败操作当时保存的远端证据。 */
  historicalRemoteSummary?: string;
  message: string;
}

interface ConnectionConflictCandidate {
  side: 'local' | 'remote';
  id: string;
  source: string;
  target: string;
  relationKind: string;
  identityVersion: string;
}

interface ConnectionConflictGroup {
  key: string;
  label: string;
  reason: string;
  candidates: ConnectionConflictCandidate[];
}

function connectionIdentityVersion(connection: Connection): 1 | 2 | 'unknown' {
  if (connection.identityVersion === 1 || connection.identityVersion === 2) return connection.identityVersion;
  if (connection.identityVersion === undefined || connection.identityVersion === null) return 1;
  return 'unknown';
}

function connectionRelationKind(connection: Connection): string {
  const version = connectionIdentityVersion(connection);
  return version === 2 ? '独立关系' : version === 1 ? '端点唯一' : '未知关系';
}

function connectionEvidenceLabel(connection: Connection): string {
  const endpoints = `${connection.source || '?'} -> ${connection.target || '?'}`;
  const version = connectionIdentityVersion(connection);
  return `#${connection.id} · ${connectionRelationKind(connection)} · v${version} · ${endpoints}`
    + (connection.title ? ` · ${connection.title}` : '');
}

function connectionCandidate(connection: Connection, side: 'local' | 'remote'): ConnectionConflictCandidate {
  return {
    side,
    id: connection.id,
    source: connection.source,
    target: connection.target,
    relationKind: connectionRelationKind(connection),
    identityVersion: String(connectionIdentityVersion(connection)),
  };
}

function addConnectionConflictGroup(
  groups: Map<string, ConnectionConflictGroup>,
  group: ConnectionConflictGroup,
): void {
  const existing = groups.get(group.key);
  if (!existing) {
    groups.set(group.key, group);
    return;
  }
  const seen = new Set(existing.candidates.map(candidate => `${candidate.side}:${candidate.id}:${candidate.source}:${candidate.target}`));
  for (const candidate of group.candidates) {
    const key = `${candidate.side}:${candidate.id}:${candidate.source}:${candidate.target}`;
    if (seen.has(key)) continue;
    seen.add(key);
    existing.candidates.push(candidate);
  }
}

function collectIdConflictGroups(
  local: Project['connections'],
  remote: Project['connections'],
): Map<string, ConnectionConflictGroup> {
  const groups = new Map<string, ConnectionConflictGroup>();
  const localById = new Map<string, Connection[]>();
  const remoteById = new Map<string, Connection[]>();
  for (const connection of local) localById.set(connection.id, [...(localById.get(connection.id) ?? []), connection]);
  for (const connection of remote) remoteById.set(connection.id, [...(remoteById.get(connection.id) ?? []), connection]);

  for (const [id, localCopies] of localById) {
    const remoteCopies = remoteById.get(id);
    if (!remoteCopies) continue;
    for (const localCopy of localCopies) {
      for (const remoteCopy of remoteCopies) {
        const payloadDiffers = localCopy.source !== remoteCopy.source || localCopy.target !== remoteCopy.target;
        const versionDiffers = connectionIdentityVersion(localCopy) !== connectionIdentityVersion(remoteCopy);
        if (!payloadDiffers && !versionDiffers) continue;
        // Tombstone wins over active identity edits; do not offer a side that would resurrect it.
        if (localCopy.deletedAt || remoteCopy.deletedAt) continue;
        addConnectionConflictGroup(groups, {
          key: `id:${id}`,
          label: `关系 ID ${id}`,
          reason: payloadDiffers ? '端点不同' : '身份版本不同',
          candidates: [connectionCandidate(localCopy, 'local'), connectionCandidate(remoteCopy, 'remote')],
        });
      }
    }
  }
  return groups;
}

function collectEndpointConflictGroups(
  local: Project['connections'],
  remote: Project['connections'],
): Map<string, ConnectionConflictGroup> {
  const groups = new Map<string, ConnectionConflictGroup>();
  const buckets = new Map<string, { source: string; target: string; candidates: ConnectionConflictCandidate[] }>();
  for (const [side, connections] of [['local', local], ['remote', remote]] as const) {
    for (const connection of connections) {
      if (connection.deletedAt || connectionIdentityVersion(connection) !== 1) continue;
      const key = JSON.stringify([connection.source, connection.target]);
      const bucket = buckets.get(key) ?? { source: connection.source, target: connection.target, candidates: [] };
      bucket.candidates.push(connectionCandidate(connection, side));
      buckets.set(key, bucket);
    }
  }
  for (const [key, bucket] of buckets) {
    if (new Set(bucket.candidates.map(candidate => candidate.id)).size < 2) continue;
    addConnectionConflictGroup(groups, {
      key: `endpoint:${key}`,
      label: `${bucket.source} → ${bucket.target}`,
      reason: '旧版端点身份冲突',
      candidates: bucket.candidates,
    });
  }
  return groups;
}

function buildConnectionConflictGroups(
  local: Project['connections'],
  remote: Project['connections'],
): ConnectionConflictGroup[] {
  const groups = new Map<string, ConnectionConflictGroup>();
  for (const group of [
    ...collectIdConflictGroups(local, remote).values(),
    ...collectEndpointConflictGroups(local, remote).values(),
  ]) addConnectionConflictGroup(groups, group);
  return [...groups.values()].sort((left, right) => left.label.localeCompare(right.label));
}

function buildConnectionChoices(
  groups: readonly ConnectionConflictGroup[],
  selections: ReadonlyMap<string, ConnectionResolutionChoice>,
): Record<string, ConnectionResolutionChoice> {
  const choices: Record<string, ConnectionResolutionChoice> = {};
  for (const group of groups) {
    const side = selections.get(group.key);
    if (!side) continue;
    const candidates = group.candidates.filter(candidate => candidate.side === side);
    if (candidates.length !== 1) continue;
    choices[candidates[0].id] = side;
  }
  return choices;
}

function pendingConnectionGroups(
  groups: readonly ConnectionConflictGroup[],
  selections: ReadonlyMap<string, ConnectionResolutionChoice>,
): number {
  return groups.filter(group => {
    const side = selections.get(group.key);
    return !side || group.candidates.filter(candidate => candidate.side === side).length !== 1;
  }).length;
}

/**
 * 冲突解决模态框组件
 * 提供本地/远程版本选择及智能合并功能
 * 包含字段级别的差异对比视图和逐任务选择性保留
 */
@Component({
  selector: 'app-conflict-modal',
  standalone: true,
  imports: [CommonModule, ConflictTaskDiffComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  styles: [`
    :host {
      --paper: var(--theme-bg, #F9F8F6);
      --surface: var(--theme-card-bg, #FFFFFF);
      --ink: var(--theme-text-dark, #292524);
      --muted: var(--theme-text, #57534e);
      --line: var(--theme-border, #e7e5e4);
      --accent: var(--theme-primary, #4f46e5);
      color: var(--ink);
      font-family: inherit;
    }
    .conflict-modal-shell { width: min(calc(100vw - 2rem), 420px); border: 1px solid var(--line); background: var(--surface); color: var(--ink); }
    .conflict-modal-head { border-color: var(--line); background: var(--surface); padding: 16px 18px 12px; }
    .conflict-modal-title { font-size: 20px; font-weight: 650; line-height: 1.3; }
    .conflict-modal-body { background: var(--paper); }
    .conflict-modal-accent { background: var(--accent); color: #fff; }
    :host-context([data-color-mode="dark"]) .conflict-modal-accent { color: #111827; }
  `],
  template: `
    <div
      data-testid="conflict-modal"
      role="dialog"
      aria-modal="true"
      aria-labelledby="conflict-modal-title"
      aria-describedby="conflict-modal-description"
      class="conflict-modal-shell flex max-h-[90vh] flex-col overflow-hidden rounded-2xl shadow-2xl"
      (keydown.escape)="onEscape($event)"
      (click)="$event.stopPropagation()">
      <div class="conflict-modal-head flex shrink-0 items-center gap-3 border-b">
        <div class="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-amber-100 dark:bg-amber-900/50">
          <svg class="h-5 w-5 text-amber-700 dark:text-amber-300" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
            <path d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-3L13.732 4c-.77-1.333-2.694-1.333-3.464 0L3.34 16c-.77 1.333.192 3 1.732 3z"/>
          </svg>
        </div>
        <div class="min-w-0 flex-1">
          <h3 id="conflict-modal-title" class="conflict-modal-title text-stone-800 dark:text-stone-100">解决冲突</h3>
          <p class="mt-0.5 break-words text-sm text-stone-500 dark:text-stone-400">{{ conflictData()?.localProject?.name || conflictData()?.remoteProject?.name || '当前项目' }}</p>
          <p id="conflict-modal-description" class="sr-only">逐项确认要保留的任务版本，然后应用选择</p>
        </div>
        <button
          type="button"
          data-testid="conflict-cancel"
          (click)="cancel.emit()"
          [disabled]="isResolving()"
          aria-label="稍后解决"
          class="flex min-h-11 min-w-11 shrink-0 items-center justify-center rounded-full text-stone-500 transition-colors hover:bg-stone-100 hover:text-stone-800 disabled:cursor-not-allowed disabled:opacity-60 dark:text-stone-400 dark:hover:bg-stone-800 dark:hover:text-stone-100">
          <svg class="h-5 w-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path stroke-linecap="round" d="M6 6l12 12M18 6L6 18"/></svg>
        </button>
      </div>

      <div class="conflict-modal-body min-h-0 flex-1 overflow-y-auto px-4 py-3">
        @if (isResolving()) {
          <div class="mb-3 flex items-center gap-2 rounded-xl bg-amber-50 px-3 py-2.5 text-sm text-amber-800 dark:bg-amber-900/30 dark:text-amber-200"
               aria-live="polite" aria-busy="true">
            <svg class="h-4 w-4 shrink-0 animate-spin" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
              <circle cx="12" cy="12" r="9" class="opacity-30"/><path d="M21 12a9 9 0 00-9-9"/>
            </svg>
            <span class="font-medium">{{ activeResolutionLabel() }}</span>
          </div>
        }

        <div class="mb-3 flex flex-wrap items-center gap-x-4 gap-y-1 text-sm text-stone-600 dark:text-stone-300">
          <span>本地 <strong class="text-stone-800 dark:text-stone-100">{{ localTasks().length }}</strong> 项</span>
          <span>云端 <strong class="text-stone-800 dark:text-stone-100">{{ remoteSnapshotFresh() ? remoteTasks().length : '未确认' }}</strong> 项</span>
        </div>

        @if (!remoteSnapshotFresh()) {
          <div role="status" class="mb-3 rounded-xl bg-amber-50 px-3 py-2.5 text-sm text-amber-800 dark:bg-amber-900/30 dark:text-amber-200">
            本轮云端快照尚未确认。重新同步后才能逐项选择。
          </div>
        }

        @if (connectionConflictGroups().length > 0) {
          <section data-testid="conflict-connection-choices" class="mb-3 space-y-2 rounded-xl border border-stone-200 p-3 dark:border-stone-700">
            <h4 class="text-sm font-semibold text-stone-800 dark:text-stone-100">连接冲突 · {{ connectionConflictGroups().length }} 项</h4>
            @for (group of connectionConflictGroups(); track group.key) {
              <div class="space-y-2 border-t border-stone-100 pt-2 first:border-0 first:pt-0 dark:border-stone-700">
                <p class="text-sm text-stone-600 dark:text-stone-300">{{ group.label }} · {{ group.reason }}</p>
                <div class="grid gap-2 sm:grid-cols-2">
                  @for (candidate of group.candidates; track candidate.side + ':' + candidate.id + ':' + $index) {
                    <button
                      type="button"
                      (click)="selectConnectionCandidate(group.key, candidate.side)"
                      [disabled]="isResolving()"
                      [attr.aria-pressed]="connectionSelection(group.key) === candidate.side"
                      [ngClass]="{
                        'border-indigo-500 bg-indigo-50 text-indigo-800 dark:border-indigo-500 dark:bg-indigo-900/40 dark:text-indigo-200': connectionSelection(group.key) === candidate.side && candidate.side === 'local',
                        'border-teal-500 bg-teal-50 text-teal-800 dark:border-teal-500 dark:bg-teal-900/40 dark:text-teal-200': connectionSelection(group.key) === candidate.side && candidate.side === 'remote',
                        'border-stone-200 bg-white text-stone-600 dark:border-stone-600 dark:bg-stone-800 dark:text-stone-300': connectionSelection(group.key) !== candidate.side
                      }"
                      class="min-h-14 rounded-lg border px-3 py-2 text-left transition-colors disabled:cursor-not-allowed disabled:opacity-60">
                      <span class="block text-sm font-semibold">{{ candidate.side === 'local' ? '保留本地' : '保留云端' }}</span>
                      <span class="mt-1 block break-all font-mono text-[13px] opacity-80">#{{ candidate.id }} · {{ candidate.relationKind }} · v{{ candidate.identityVersion }}</span>
                      <span class="mt-0.5 block break-all text-[13px] opacity-70">{{ candidate.source }} -> {{ candidate.target }}</span>
                    </button>
                  }
                </div>
              </div>
            }
          </section>
        }

        @if (remoteSnapshotFresh() && selectiveMode()) {
          <div class="mb-3">
            <app-conflict-task-diff
              [showFilters]="false"
              [localTasks]="localTasks()"
              [remoteTasks]="remoteTasks()"
              [conflictKey]="conflictModalIdentity()"
              [selectable]="!isResolving()"
              [recommendations]="recommendations()"
              [applyEnabled]="canApplySuggestedResolution()"
              [pendingSelectionCount]="getPendingSelectionCount()"
              [additionalChoiceCount]="connectionConflictGroups().length"
              [additionalSelectedCount]="getSelectedConnectionCount()"
              (selectionChange)="onSelectionChange($event)"
              (applySelection)="applySuggestedResolution()" />
          </div>
        }

        @if (operationConflictSummaries().length > 0) {
          <details class="mb-3 rounded-xl border border-amber-200 bg-amber-50/60 dark:border-amber-800/60 dark:bg-amber-900/20">
            <summary class="flex min-h-12 cursor-pointer items-center px-3 text-sm font-semibold text-amber-800 dark:text-amber-200">
              查看处理依据 · {{ operationConflictSummaries().length }} 项
            </summary>
            <div class="space-y-2 border-t border-amber-200 px-3 py-3 dark:border-amber-800/60">
              @for (summary of operationConflictSummaries(); track summary.id) {
                <div class="border-l-2 border-amber-400 pl-2">
                  <p class="text-sm font-semibold text-stone-800 dark:text-stone-100">{{ summary.actionLabel }} · {{ summary.reasonLabel }}</p>
                  <p class="mt-1 break-words text-sm text-stone-600 dark:text-stone-300"><span class="text-stone-500 dark:text-stone-400">本地：</span>{{ summary.localSummary }}</p>
                  @if (summary.remoteSummary) {
                    <p class="mt-0.5 break-words text-sm text-stone-600 dark:text-stone-300"><span class="text-stone-500 dark:text-stone-400">当前云端：</span>{{ summary.remoteSummary }}</p>
                  }
                  @if (summary.historicalRemoteSummary) {
                    <p class="mt-0.5 break-words text-[13px] text-stone-500 dark:text-stone-400">历史操作时记录：{{ summary.historicalRemoteSummary }}</p>
                  }
                  <p class="mt-1 break-words text-sm text-stone-600 dark:text-stone-300">{{ summary.message }}</p>
                </div>
              }
            </div>
          </details>
        }

        <details class="rounded-xl border border-stone-200 dark:border-stone-700">
          <summary class="flex min-h-12 cursor-pointer items-center px-3 text-sm font-semibold text-stone-700 dark:text-stone-200">其他处理方式</summary>
          <div class="space-y-2 border-t border-stone-200 p-3 dark:border-stone-700">
            <button
              type="button"
              data-testid="conflict-selective-toggle"
              (click)="toggleSelectiveMode()"
              [disabled]="isResolving()"
              class="min-h-11 w-full rounded-lg border border-stone-200 px-3 text-sm font-medium text-stone-700 transition-colors hover:bg-stone-50 disabled:cursor-not-allowed disabled:opacity-60 dark:border-stone-600 dark:text-stone-200 dark:hover:bg-stone-800">
              {{ selectiveMode() ? '改为整项目处理' : '改为逐项选择' }}
            </button>

            <button
              type="button"
              data-testid="conflict-resolve-local"
              (click)="resolveLocal.emit()"
              [disabled]="isResolving()"
              [attr.aria-busy]="isResolving() && activeResolution() === 'local'"
              class="min-h-14 w-full rounded-lg border border-stone-200 px-3 py-2 text-left text-sm font-semibold text-stone-800 transition-colors hover:border-indigo-400 disabled:cursor-not-allowed disabled:opacity-60 dark:border-stone-600 dark:text-stone-100">
              保留本地修改
              <span class="mt-0.5 block font-normal text-stone-500 dark:text-stone-400">覆盖云端对应修改</span>
            </button>
            <button
              type="button"
              data-testid="conflict-resolve-remote"
              (click)="resolveRemote.emit()"
              [disabled]="isResolving()"
              [attr.aria-busy]="isResolving() && activeResolution() === 'remote'"
              class="min-h-14 w-full rounded-lg border border-stone-200 px-3 py-2 text-left text-sm font-semibold text-stone-800 transition-colors hover:border-teal-400 disabled:cursor-not-allowed disabled:opacity-60 dark:border-stone-600 dark:text-stone-100">
              采用云端版本
              <span class="mt-0.5 block font-normal text-stone-500 dark:text-stone-400">放弃本地未同步修改</span>
            </button>
            <button
              data-testid="conflict-merge"
              (click)="resolveMerge.emit()"
              [disabled]="isResolving() || connectionConflictGroups().length > 0"
              class="min-h-11 w-full rounded-lg border border-stone-200 px-3 text-sm font-medium text-stone-700 transition-colors hover:bg-stone-50 disabled:cursor-not-allowed disabled:opacity-50 dark:border-stone-600 dark:text-stone-200 dark:hover:bg-stone-800">
              合并并保留两边修改
            </button>

            @if (canApplySuggestedResolution()) {
              <button
                data-testid="conflict-apply-suggested"
                (click)="applySuggestedResolution()"
                [disabled]="isResolving()"
                class="conflict-modal-accent min-h-12 w-full rounded-lg px-3 text-sm font-semibold transition-colors disabled:cursor-not-allowed disabled:opacity-60">
                {{ isResolving() && activeResolution() === 'plan' ? '正在应用系统建议' : suggestedResolutionLabel() }}
              </button>
            }
          </div>
        </details>
      </div>
    </div>
  `
})
export class ConflictModalComponent {
  private readonly autoResolver = inject(ConflictAutoResolverService);

  private readonly conflictDataSignal = signal<ConflictModalData | null>(null);
  private readonly isResolvingSignal = signal(false);
  private readonly activeResolutionSignal = signal<ConflictAction | null>(null);
  private lastConflictIdentity = '';

  /** 冲突数据（本地和远程项目信息） */
  readonly conflictData = computed(() => this.conflictDataSignal());
  readonly conflictModalIdentity = computed(() => buildConflictModalIdentity(this.conflictDataSignal()));
  readonly isResolving = computed(() => this.isResolvingSignal());
  readonly activeResolution = computed(() => this.activeResolutionSignal());

  @Input({ alias: 'conflictData' })
  set conflictDataInput(value: ConflictModalData | null) {
    const identity = buildConflictModalIdentity(value);
    if (this.lastConflictIdentity && identity !== this.lastConflictIdentity) {
      this.taskResolutions.set(new Map());
      this.connectionResolutions.set(new Map());
      this.selectiveMode.set(true);
      this.detailsOpen.set(false);
    }
    this.lastConflictIdentity = identity;
    this.conflictDataSignal.set(value);
  }

  @Input({ alias: 'isResolving' })
  set isResolvingInput(value: boolean) {
    this.isResolvingSignal.set(Boolean(value));
  }

  @Input({ alias: 'activeResolution' })
  set activeResolutionInput(value: ConflictAction | null) {
    this.activeResolutionSignal.set(value);
  }

  @Output() resolveLocal = new EventEmitter<void>();
  @Output() resolveRemote = new EventEmitter<void>();
  @Output() resolveMerge = new EventEmitter<void>();
  @Output() applyPlan = new EventEmitter<ConflictResolutionPlan>();
  @Output() cancel = new EventEmitter<void>();

  /** 是否启用逐任务选择模式 */
  selectiveMode = signal(true);
  /** 是否展开差异详情（默认收起，减少噪音） */
  detailsOpen = signal(false);
  /** 用户逐任务选择结果 */
  taskResolutions = signal<TaskResolutionMap>(new Map());
  /** 用户按连接冲突组选择保留侧。 */
  connectionResolutions = signal<Map<string, ConnectionResolutionChoice>>(new Map());

  /** 当前本地任务快照；历史 operation 证据只用于审计，不覆盖当前实体。 */
  localTasks = computed<Task[]>(() => this.conflictData()?.localProject?.tasks || []);

  /** 只有新鲜确认的 remoteProject 才能作为当前云端比较基线。 */
  readonly remoteSnapshotFresh = computed(() => this.conflictData()?.remoteSnapshotFresh === true);

  remoteTasks = computed<Task[]>(() => (
    this.remoteSnapshotFresh()
      ? this.conflictData()?.remoteProject?.tasks || []
      : []
  ));

  autoReport = computed(() => {
    const data = this.conflictData();
    if (!data || !this.remoteSnapshotFresh()) {
      return null;
    }

    return this.autoResolver.analyze(
      data.projectId,
      this.localTasks(),
      this.remoteTasks(),
    );
  });

  recommendations = computed(() => this.autoReport()?.recommendations || []);
  operationConflictSummaries = computed(() => this.mapOperationConflictSummaries(
    this.conflictData()?.operationConflicts,
  ));
  connectionConflictGroups = computed(() => {
    const data = this.conflictData();
    if (!data || !this.remoteSnapshotFresh()) return [];
    return buildConnectionConflictGroups(
      data.localProject?.connections ?? [],
      data.remoteProject?.connections ?? [],
    );
  });
  overallSuggestion = computed(() => (
    this.remoteSnapshotFresh()
      ? this.autoReport()?.overallSuggestion || '系统已完成冲突诊断'
      : '云端版本尚未确认，暂不提供自动建议'
  ));
  activeResolutionLabel = computed(() => {
    switch (this.activeResolution()) {
      case 'local':
        return '正在保留本地修改并覆盖云端…';
      case 'remote':
        return '正在采用云端版本并放弃本地未同步修改…';
      case 'merge':
        return '正在合并并保留两边修改…';
      case 'plan':
        return '正在按系统建议逐任务处理冲突…';
      default:
        return '正在处理冲突…';
    }
  });

  onSelectionChange(selections: TaskResolutionMap): void {
    this.taskResolutions.set(selections);
  }

  selectConnectionCandidate(groupKey: string, side: ConnectionResolutionChoice): void {
    this.connectionResolutions.update(current => {
      const next = new Map(current);
      if (next.get(groupKey) === side) next.delete(groupKey);
      else next.set(groupKey, side);
      return next;
    });
  }

  connectionSelection(groupKey: string): ConnectionResolutionChoice | undefined {
    return this.connectionResolutions().get(groupKey);
  }

  toggleSelectiveMode(): void {
    this.detailsOpen.set(true);
    this.selectiveMode.set(!this.selectiveMode());
  }

  canApplySuggestedResolution(): boolean {

    const selectableTaskIds = getSelectableConflictTaskIds(this.localTasks(), this.remoteTasks());

    const hasTaskChoices = selectableTaskIds.length > 0;

    const hasConnectionChoices = this.connectionConflictGroups().length > 0;

    return this.remoteSnapshotFresh()

      && (hasTaskChoices || hasConnectionChoices)

      && this.getPendingTaskSelections() === 0
      && this.getPendingConnectionSelections() === 0;
  }

  suggestedResolutionLabel(): string {
    const selectedCount = this.taskResolutions().size + this.connectionResolutions().size;
    return selectedCount > 0 ? `应用系统建议与 ${selectedCount} 项选择` : '应用系统建议';
  }

  suggestedResolutionSummary(): string {
    const report = this.autoReport();
    const manualPending = this.getPendingTaskSelections();
    const connectionPending = this.getPendingConnectionSelections();
    const selectedCount = this.taskResolutions().size + this.connectionResolutions().size;
    if (!report && this.connectionConflictGroups().length === 0) {
      return '系统建议不可用';
    }
    if (manualPending > 0 || connectionPending > 0) {
      const pending = manualPending + connectionPending;
      return `仍有 ${pending} 项高风险冲突需要您确认。`;
    }

    if (selectedCount > 0) {
      return `将优先采用您的 ${selectedCount} 项明确选择，其余项目按现有方案处理。`;
    }

    return report?.recommendations.length
      ? '系统已完成逐任务判断，应用后会按任务分别保留本地或云端版本。'
      : '连接冲突需要明确选择本地或云端后应用。';
  }

  applySuggestedResolution(): void {
    if (!this.canApplySuggestedResolution()) {
      return;
    }

    this.applyPlan.emit(this.buildResolutionPlan());
  }

  onEscape(event: KeyboardEvent): void {
    if (this.isResolving()) {
      return;
    }

    event.preventDefault();
    event.stopPropagation();
    this.cancel.emit();
  }

  private mapOperationConflictSummaries(
    operationConflicts: OperationConflictRecord[] | undefined,
  ): OperationConflictSummary[] {
    if (!operationConflicts?.length) {
      return [];
    }

    const data = this.conflictData();
    return operationConflicts.map((conflict, index) => {
      const currentRemote = this.remoteSnapshotFresh()
        ? this.findSnapshotEntity(data?.remoteProject, conflict)
        : undefined;
      return {
        id: conflict.operationId || conflict.actionId || `${conflict.entityType}:${conflict.entityId}:${index}`,
        actionLabel: this.getOperationConflictActionLabel(conflict.actionType),
        reasonLabel: this.getOperationConflictReasonLabel(conflict.reason),
        localSummary: this.summarizeOperationConflictEntity(conflict.localEntity, conflict.entityType),
        remoteSummary: currentRemote
          ? this.summarizeOperationConflictEntity(currentRemote, conflict.entityType)
          : undefined,
        historicalRemoteSummary: conflict.remoteEntity
          ? this.summarizeOperationConflictEntity(conflict.remoteEntity, conflict.entityType)
          : undefined,
        message: conflict.message,
      };
    });
  }

  private findSnapshotEntity(
    project: Project | undefined,
    conflict: OperationConflictRecord,
  ): OperationConflictRecord['localEntity'] | undefined {
    const entities = conflict.entityType === 'task' ? project?.tasks : project?.connections;
    return entities?.find(entity => entity.id === conflict.entityId);
  }

  private getOperationConflictActionLabel(actionType: OperationConflictRecord['actionType']): string {
    const labels: Record<OperationConflictRecord['actionType'], string> = {
      'task:create': '创建任务',
      'task:update': '更新任务',
      'task:delete': '删除任务',
      'connection:create': '创建关联',
      'connection:update': '更新关联',
      'connection:delete': '删除关联',
    };

    return labels[actionType];
  }

  private getOperationConflictReasonLabel(reason: OperationConflictRecord['reason']): string {
    const labels: Record<OperationConflictRecord['reason'], string> = {
      'remote-newer': '云端版本较新',
      'remote-tombstone': '云端已删除',
      'identity-conflict': '关系身份冲突',
      version_mismatch: '版本不匹配',
    };

    return labels[reason];
  }

  private summarizeOperationConflictEntity(
    entity: OperationConflictRecord['localEntity'] | OperationConflictRecord['remoteEntity'],
    entityType: OperationConflictRecord['entityType'],
  ): string {
    if (!entity) {
      return '无可用快照';
    }

    if (entityType === 'connection') {
      return connectionEvidenceLabel(entity as Connection);
    }

    const task = entity as Task;
    return task.title || task.displayId || task.id;
  }

  private getPendingTaskSelections(): number {

    return getSelectableConflictTaskIds(this.localTasks(), this.remoteTasks())

      .filter(taskId => !this.taskResolutions().has(taskId)).length;

  }

  private getPendingConnectionSelections(): number {
    return pendingConnectionGroups(this.connectionConflictGroups(), this.connectionResolutions());
  }

  getSelectedConnectionCount(): number {
    return Math.max(0, this.connectionConflictGroups().length - this.getPendingConnectionSelections());
  }

  getPendingSelectionCount(): number {
    return this.getPendingTaskSelections() + this.getPendingConnectionSelections();
  }

  private buildResolutionPlan(): ConflictResolutionPlan {
    const taskChoices: Record<string, TaskResolutionChoice> = {};
    const selections = this.taskResolutions();

    for (const recommendation of this.autoReport()?.recommendations || []) {
      const userChoice = selections.get(recommendation.taskId);
      if (userChoice) {
        taskChoices[recommendation.taskId] = userChoice;
        continue;
      }

      taskChoices[recommendation.taskId] = recommendation.recommendation === 'remote' ? 'remote' : 'local';
    }

    for (const [taskId, choice] of selections) {
      taskChoices[taskId] = choice;
    }

    const connectionChoices = buildConnectionChoices(
      this.connectionConflictGroups(),
      this.connectionResolutions(),
    );
    return {
      taskChoices,
      connectionChoices,
      appliedBy: selections.size === 0 && this.connectionResolutions().size === 0 ? 'system' : 'mixed',
    };
  }
}
