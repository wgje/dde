import { resolveBackupOwnerUserId, emptyDataSafetyMetadataRestoreCounts, readStageCount, readMetadataCounts } from './local-backup-file-preview.helpers';
import { signal, inject, Injector, Injectable, computed } from '@angular/core';
import { previewQueueEscapeFile, queueEscapeEvidenceForFile, restoreQueueEscapeFile, type QueueEscapeFile, type QueueEscapePreview } from './local-backup-queue-escape.helpers';
import { readLatestQueueEscapeEvidence, type QueueEscapeEvidence } from './local-backup-queue-escape-evidence';
import { LocalBackupService } from '../../../../services/local-backup.service';
import { ImportService } from '../../../../services/import.service';
import { LoggerService } from '../../../../services/logger.service';
import { LOCAL_BACKUP_CONFIG } from '../../../../config/local-backup.config';
import type { Attachment, Project } from '../../../../models';
import type { ExportData } from '../../../../services/export.service';
import type { BackupData } from '../../../../../supabase/functions/_shared/backup-utils';
import {
  extractBackupActionQueueActionsForRestore,
  haveSameQueuedActionRestoreSnapshots,
} from '../../../../services/action-queue-restore.helpers';
import { ActionQueueService } from '../../../../services/action-queue.service';
import type { QueuedAction } from '../../../../services/action-queue.types';
import { LOCAL_QUEUE_CONFIG } from '../../../../services/action-queue-storage.helpers';
import { QueueBackupService } from '../../../../services/queue-backup.service';
import {
  countRestorableAttachmentUploadsFromBackup,
  type DataSafetyMetadataRestoreCounts,
} from '../../../../services/import-backup-conversion.helpers';
import { BackupDataSafetyMetadataRestoreService } from '../../../../services/backup-data-safety-metadata-restore.service';
import { DisasterBackupService } from '../../../../services/disaster-backup.service';
import { hasAttachmentCleanupEvidence } from '../../../../services/attachment-cleanup-quarantine.helpers';
import { ProjectStateService } from '../../../../services/project-state.service';
import { adaptDataSafetyExport } from '../../../../services/data-safety-export-evidence';
import { serializeRawEvidence } from '../../../../services/data-safety-evidence-json';
import {
  buildLocalBackupFilename,
  createLocalBackupTimestamp,
} from '../../../../services/local-backup-file.helpers';
import { AuthService } from '../../../../services/auth.service';
import {
  AttachmentRestoreHoldService,
  type AttachmentRestoreHoldRunResult,
  type AttachmentRestoreHoldTask,
} from '../../../../services/attachment-restore-hold.service';
import { AttachmentRestoreHoldRegistryService } from '../../../../services/attachment-restore-hold-registry.service';
import type {
  AttachmentRestoreHoldRegistryAcquireResult,
} from '../../../../services/attachment-restore-hold-registry.types';
import { AUTH_CONFIG } from '../../../../config/auth.config';
import { LocalBackupUiRestoreTransactionService } from '../../../../services/local-backup-ui-restore-transaction.service';
import { validateLocalMutationRecoveryForFullBackupRestore } from '../../../../services/local-mutation-recovery-full-backup.helpers';
import { LocalBackupUiRestoreStageService } from '../../../../services/local-backup-ui-restore-stage.service';
import type {
  LocalBackupUiRestoreStageProtocolResult,
} from '../../../../services/local-backup-ui-restore-stage-protocol';
import type {
  LocalBackupUiRestoreMarker,
  LocalBackupUiRestoreSource,
} from '../../../../services/local-backup-ui-restore-types';
import {
  assertOwnerFence,
  captureRetryQueueDualSourceHoldBundle,
  createRetryQueueDualSourceHoldOwnerFence,
  decodeRetryQueueDualSourceHoldBundle,
  RetryQueueDualSourceHoldError,
  RETRY_QUEUE_DUAL_SOURCE_HOLD_BUNDLE_MAX_TEXT_BYTES,
  serializeRetryQueueDualSourceHoldBundle,
  type RetryQueueDualSourceHoldBundle,
  type RetryQueueDualSourceHoldOwnerFence,
  type RetryQueueDualSourceHoldSummary,
} from '../../../../services/retry-queue-dual-source-hold-bundle';
import {
  listRetryQueueDualSourceHoldDigests,
  readRetryQueueDualSourceHoldRecord,
  restoreRetryQueueDualSourceHoldBundle,
  RETRY_QUEUE_DUAL_SOURCE_HOLD_LIST_DEFAULT_LIMIT,
  serializeRetryQueueDualSourceHoldRecordForExport,
} from '../../../../services/retry-queue-dual-source-hold-store';
import { RetryQueueDualSourceRawSnapshotError } from '../../../../services/data-safety-indexeddb-retry-queue-local-state';

export interface LocalBackupRestorePreview {
  projects: number;
  tasks: number;
  connections: number;
  attachmentUploads: number;
  actionQueue: number;
  retryQueue: number;
  deadLetters: number;
  conflicts: number;
  projectCursors: number;
  lastSyncTime: number;
  replayLog: number;
  lastWriteExplain: number;
  taskTombstones: number;
  connectionTombstones: number;
}

type RestoredLocalStateCounts = Omit<
  LocalBackupRestorePreview,
  'projects' | 'tasks' | 'connections'
>;

interface RestoreRunContext {
  generation: number;
  ownerUserId: string;
  authIdentityFence: string;
}

interface PendingRestoreContext extends RestoreRunContext {
  data: ExportData;
  rawBackupData: BackupData;
  source: LocalBackupUiRestoreSource;
}

export interface RetryQueueHoldSavedListState {
  open: boolean;
  items: string[];
  nextCursor: string | null;
  loading: boolean;
  exportingContentDigest: string | null;
  error: string;
  notice: string;
}

interface RetryQueueHoldSavedListInternalState extends RetryQueueHoldSavedListState {
  ownerUserId: string;
  authIdentityFence: string;
}

function emptyRetryQueueHoldSavedListState(): RetryQueueHoldSavedListState {
  return { open: false, items: [], nextCursor: null, loading: false, exportingContentDigest: null, error: '', notice: '' };
}

function emptyRetryQueueHoldSavedListInternalState(
  ownerUserId = '',
  authIdentityFence = '',
): RetryQueueHoldSavedListInternalState {
  return { ...emptyRetryQueueHoldSavedListState(), ownerUserId, authIdentityFence };
}

function publicRetryQueueHoldSavedListState(
  state: RetryQueueHoldSavedListInternalState,
): RetryQueueHoldSavedListState {
  return {
    open: state.open,
    items: state.items,
    nextCursor: state.nextCursor,
    loading: state.loading,
    exportingContentDigest: state.exportingContentDigest,
    error: state.error,
    notice: state.notice,
  };
}

interface PendingRetryQueueHoldContext {
  bundle: RetryQueueDualSourceHoldBundle | null;
  summary: RetryQueueDualSourceHoldSummary | null;
  generation: number;
  ownerUserId: string;
  authIdentityFence: string;
  savedContentDigest: string | null;
}

type RetryQueueHoldOperationKind = 'export' | 'load' | 'restore' | 'reexport' | 'saved-list' | 'saved-export';
interface RetryQueueHoldOperation {
  readonly kind: RetryQueueHoldOperationKind;
  readonly generation: number;
  readonly ownerUserId: string;
  readonly authIdentityFence: string;
}

interface AttachmentHoldOutcome {
  missingCount: number;
  objectCount: number;
  registryRunId: string | null;
}

class RestoreContextChangedError extends Error {}
class ActionQueueRestoreReadbackError extends Error {}

/**
 * 本地备份 UI 服务
 *
 * 职责：
 * - 备份/恢复流程的 UI 状态管理
 * - 备份文件列表展示与选择
 * - 恢复预览与确认流程
 * - 自动备份开关协调
 *
 * 从 SettingsModalComponent 抽离（2026-05-13）
 */
@Injectable()
export class LocalBackupUIService {
  private readonly localBackupService = inject(LocalBackupService);
  private readonly importService = inject(ImportService);
  private readonly logger = inject(LoggerService);
  private readonly authService = inject(AuthService);
  private readonly attachmentRestoreHold = inject(AttachmentRestoreHoldService);
  private readonly attachmentRestoreHoldRegistry = inject(AttachmentRestoreHoldRegistryService);
  private readonly actionQueue = inject(ActionQueueService);
  private readonly queueBackup = inject(QueueBackupService);
  private readonly metadataRestore = inject(BackupDataSafetyMetadataRestoreService);
  private readonly disasterBackup = inject(DisasterBackupService);
  private readonly injector = inject(Injector);
  private readonly restoreTransaction = inject(LocalBackupUiRestoreTransactionService);
  private readonly restoreStages = inject(LocalBackupUiRestoreStageService);

  /** 恢复流程状态 */
  readonly restoreStep = signal<'idle' | 'list' | 'loading' | 'preview' | 'restoring' | 'done' | 'error'>('idle');
  readonly restoreBackupFiles = signal<{ name: string; timestamp: number; size: number }[]>([]);
  readonly restoreSelectedIndex = signal<number>(-1);
  readonly restorePreview = signal<LocalBackupRestorePreview | null>(null);
  readonly restoreError = signal<string>('');
  readonly restoreResultMsg = signal<string>('');
  readonly isRestoringFromBackup = signal(false);
  readonly isExportingDataSafetyPackage = signal(false);
  readonly isExportingDeviceLocalOriginal = signal(false);
  readonly isExportingRetryQueueHold = signal(false);
  readonly retryQueueHoldStep = signal<'idle' | 'loading' | 'preview' | 'restoring' | 'done' | 'error'>('idle');
  readonly retryQueueHoldPreview = signal<RetryQueueDualSourceHoldSummary | null>(null);
  readonly retryQueueHoldNotice = signal('');
  readonly retryQueueHoldResult = signal('');
  readonly retryQueueHoldError = signal('');
  private readonly retryQueueHoldSavedState = signal<RetryQueueHoldSavedListInternalState>(
    emptyRetryQueueHoldSavedListInternalState(),
  );
  readonly retryQueueHoldSaved = computed<RetryQueueHoldSavedListState>(() => {
    const state = this.retryQueueHoldSavedState();
    if (!state.open
      || (state.ownerUserId === this.resolveRestoreOwnerUserId()
        && state.authIdentityFence === this.authService.captureAuthIdentityFence())) {
      return publicRetryQueueHoldSavedListState(state);
    }
    return {
      ...emptyRetryQueueHoldSavedListState(),
      open: true,
      error: '账号或会话已变化；已清空旧账号列表，未导出任何内容。',
    };
  });
  readonly isRetryQueueHoldBusy = computed(() => this.isExportingRetryQueueHold()
    || this.retryQueueHoldStep() === 'loading'
    || this.retryQueueHoldStep() === 'restoring'
    || this.retryQueueHoldSavedState().loading
    || this.retryQueueHoldSavedState().exportingContentDigest !== null);
  readonly attachmentRestoreHoldStatus = signal<'idle' | 'acquiring' | 'held' | 'unknown'>('idle');
  readonly restoreOrigin = signal<'directory' | 'file'>('directory');
  readonly queueEscapePreview = signal<QueueEscapePreview | null>(null);
  private readonly queueEscapeEvidenceState = signal<QueueEscapeEvidence | null>(null);
  readonly queueEscapeEvidence = computed(() => {
    const evidence = this.queueEscapeEvidenceState();
    return evidence?.ownerUserId === this.resolveRestoreOwnerUserId() ? evidence : null;
  });
  private pendingQueueEscape: (QueueEscapeFile & RestoreRunContext) | null = null;

  private restoreGeneration = 0;
  private dataSafetyExportGeneration = 0;
  private deviceLocalOriginalExportGeneration = 0;
  private retryQueueHoldGeneration = 0;
  private retryQueueHoldOperation: RetryQueueHoldOperation | null = null;
  private pendingRetryQueueHold: PendingRetryQueueHoldContext | null = null;
  private pendingRestoreContext: PendingRestoreContext | null = null;
  private confirmRestorePromise: Promise<void> | null = null;

  constructor() {
    const owner = this.resolveRestoreOwnerUserId();
    void readLatestQueueEscapeEvidence(owner).then(evidence => {
      if (owner === this.resolveRestoreOwnerUserId() && !this.queueEscapeEvidenceState()) this.queueEscapeEvidenceState.set(evidence);
    }).catch(() => undefined);
  }

  /**
   * 设置本地备份目录
   */
  async handleSetupLocalBackup(): Promise<void> {
    await this.localBackupService.requestDirectoryAccess();
  }

  async handleResumeLocalBackupPermission(projectsProvider: () => Project[]): Promise<void> {
    this.localBackupService.setProjectsProvider(projectsProvider);
    const granted = await this.localBackupService.resumePermission();
    if (granted && this.localBackupService.autoBackupEnabled()) {
      this.localBackupService.startAutoBackup(projectsProvider, undefined, { silent: true });
    }
  }

  /**
   * 取消本地备份授权
   */
  async handleRevokeLocalBackup(): Promise<boolean> {
    if (!confirm('确定要取消本地备份吗？')) {
      return false;
    }
    await this.localBackupService.revokeDirectoryAccess();
    return true;
  }

  /**
   * 手动执行本地备份
   */
  async handleManualBackup(projects: Project[]): Promise<void> {
    if (projects.length === 0) {
      alert('没有可备份的项目');
      return;
    }

    const result = await this.localBackupService.performBackup(projects);

    if (result.success) {
      alert(`备份成功！\n文件：${result.filename}\n位置：${result.pathHint}`);
    } else if (result.deferred) {
      alert(`备份暂未完成：${result.error ?? '浏览器恢复连接中，请稍后重试'}`);
    } else {
      alert(`备份失败：${result.error}`);
    }
  }

  async handleDownloadDataSafetyPackage(projects: Project[]): Promise<void> {
    if (this.isExportingDataSafetyPackage()) return;

    const generation = ++this.dataSafetyExportGeneration;
    const ownerUserId = this.resolveRestoreOwnerUserId();
    const authFence = this.authService.captureAuthIdentityFence();
    this.isExportingDataSafetyPackage.set(true);
    try {
      const result = await adaptDataSafetyExport({
        strict: () => this.disasterBackup.buildLocalBlob(projects, {
          autoBackupEnabled: this.localBackupService.autoBackupEnabled(),
          autoBackupIntervalMs: this.localBackupService.autoBackupIntervalMs(),
        }).then(value => ({ value, deferredCloudUserState: value.deferredCloudUserState })),
        // Raw fallback only: resolve ProjectStateService lazily inside this provider callback so
        // construction, normal restore, and strict export never construct it (no eager edge, no
        // optional-inject error swallowing). Each invocation reads current authoritative entities.
        readEvidence: (_error, context) => this.disasterBackup.readRawExportEvidence(
          () => this.injector.get(ProjectStateService).getProjectsWithCurrentData(),
          context,
        ),
        ownerUserId: () => this.resolveRestoreOwnerUserId(),
        authFence: () => this.authService.captureAuthIdentityFence(),
        initialOwnerUserId: ownerUserId,
        initialAuthFence: authFence,
      });
      if (!this.isDataSafetyExportRunCurrent(generation, ownerUserId)) return;

      if (result.kind === 'raw-evidence') {
        this.downloadDataSafetyBlob(
          new Blob([serializeRawEvidence(result.evidence).text], { type: 'application/json' }),
          `nanoflow-export-evidence-${createLocalBackupTimestamp()}.json`,
        );
        alert('原始证据已导出；不可直接恢复。连接 identityVersion 无法校验，原始项目、任务、连接与本地队列证据已保留。');
        return;
      }

      this.downloadDataSafetyBlob(
        result.value.blob,
        buildLocalBackupFilename(createLocalBackupTimestamp()),
      );
      if (result.deferredCloudUserState) {
        alert('安全包已导出；云端用户状态本次未完整读取，包内 coverage.includesCloudUserState=false。');
      }
    } catch (error) {
      if (!this.isDataSafetyExportRunCurrent(generation, ownerUserId)) return;
      this.logger.error('导出个人数据安全包失败', error instanceof Error ? error.message : String(error));
      alert(`安全包导出失败：${error instanceof Error ? error.message : '未知错误'}`);
    } finally {
      if (generation === this.dataSafetyExportGeneration) {
        this.isExportingDataSafetyPackage.set(false);
      }
    }
  }

  /** Explicit, device-scoped original export for a corrupt/future fixed key. */
  async handleDownloadDeviceLocalOriginal(): Promise<void> {
    if (this.isExportingDeviceLocalOriginal()) return;

    const generation = ++this.deviceLocalOriginalExportGeneration;
    const authFence = this.authService.captureAuthIdentityFence();
    this.isExportingDeviceLocalOriginal.set(true);
    try {
      if (!confirm('设备原件可能含其他账号数据，仅供检查，不能直接恢复。是否导出？')) return;
      if (generation !== this.deviceLocalOriginalExportGeneration
        || this.authService.captureAuthIdentityFence() !== authFence) {
        alert('设备原件导出失败：身份已变化');
        return;
      }

      const result = await this.disasterBackup.buildDeviceLocalOriginalBlob({ authFence });
      if (generation !== this.deviceLocalOriginalExportGeneration
        || this.authService.captureAuthIdentityFence() !== authFence) return;
      if (!result) {
        alert('没有可导出的异常原件');
        return;
      }
      this.downloadDataSafetyBlob(result.blob, result.filename);
    } catch (error) {
      if (generation !== this.deviceLocalOriginalExportGeneration
        || this.authService.captureAuthIdentityFence() !== authFence) return;
      this.logger.error('导出设备原件失败', error instanceof Error ? error.message : String(error));
      alert(`设备原件导出失败：${error instanceof Error ? error.message : '未知错误'}`);
    } finally {
      if (generation === this.deviceLocalOriginalExportGeneration) {
        this.isExportingDeviceLocalOriginal.set(false);
      }
    }
  }

  /**
   * 从本地备份恢复 — 打开文件列表面板
   */
  async handleRestoreFromLocalBackup(): Promise<void> {
    if (this.isRestoringFromBackup()) return;
    const run = this.beginRestoreRun();
    this.restoreOrigin.set('directory');
    this.restoreStep.set('loading');
    this.restoreBackupFiles.set([]);
    this.restoreSelectedIndex.set(-1);
    this.restorePreview.set(null);
    this.restoreError.set('');
    this.restoreResultMsg.set('');
    try {
      const files = await this.localBackupService.listBackupFiles();
      if (!this.isRestoreRunCurrent(run)) return;
      this.restoreBackupFiles.set(files);
      this.restoreStep.set('list');
    } catch (error: unknown) {
      if (!this.isRestoreRunCurrent(run)) return;
      this.logger.error('列出备份文件失败', error instanceof Error ? error.message : String(error));
      this.restoreError.set('读取备份目录失败');
      this.restoreStep.set('error');
    }
  }

  /** 选择备份文件 */
  selectRestoreFile(index: number): void {
    if (this.isRestoringFromBackup()) return;
    this.restoreSelectedIndex.set(index);
  }

  /** 格式化备份文件日期 */
  formatBackupDate(timestamp: number): string {
    return new Date(timestamp).toLocaleString('zh-CN', {
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    });
  }

  /** 格式化备份文件大小 */
  formatBackupSize(size: number): string {
    return size >= 1048576 ? `${(size / 1048576).toFixed(1)} MB` : `${Math.round(size / 1024)} KB`;
  }

  /** 加载所选备份的预览信息 */
  async loadRestorePreview(existingProjects: Project[]): Promise<void> {
    if (this.isRestoringFromBackup()) return;
    const idx = this.restoreSelectedIndex();
    const files = this.restoreBackupFiles();
    if (idx < 0 || idx >= files.length) return;

    const run = this.beginRestoreRun();
    this.restoreStep.set('loading');
    try {
      await this.loadRestorePreviewRun(run, files[idx].name, existingProjects);
    } catch (error: unknown) {
      if (!this.isRestoreRunCurrent(run)) return;
      this.logger.error('读取备份预览失败', error instanceof Error ? error.message : String(error));
      this.restoreError.set('读取备份文件失败');
      this.restoreStep.set('error');
    }
  }

  async loadRestorePreviewFromFile(file: File, existingProjects: Project[]): Promise<void> {
    if (this.isRestoringFromBackup()) return;
    const run = this.beginRestoreRun();
    this.restoreOrigin.set('file');
    this.restoreStep.set('loading');
    this.restoreBackupFiles.set([]);
    this.restoreSelectedIndex.set(-1);
    this.restorePreview.set(null);
    this.restoreError.set('');
    this.restoreResultMsg.set('');
    try {
      await this.loadRestorePreviewFileRun(run, file, existingProjects);
    } catch (error) {
      if (!this.isRestoreRunCurrent(run)) return;
      this.logger.error('读取安全包预览失败', error instanceof Error ? error.message : String(error));
      this.restoreError.set('读取安全包文件失败');
      this.restoreStep.set('error');
    }
  }

  /** 确认恢复 */
  async confirmRestore(
    existingProjects: Project[],
  ): Promise<void> {
    if (this.confirmRestorePromise) return this.confirmRestorePromise;
    if (this.pendingQueueEscape) {
      const promise = this.confirmQueueEscape(this.pendingQueueEscape).finally(() => {
        if (this.confirmRestorePromise === promise) this.confirmRestorePromise = null;
      });
      this.confirmRestorePromise = promise;
      return promise;
    }
    const context = this.pendingRestoreContext;
    if (!context) return;
    if (!this.ensureRestoreContextCurrent(context)) return;

    const promise = this.confirmRestoreContext(context, existingProjects)
      .finally(() => {
        if (this.confirmRestorePromise === promise) {
          this.confirmRestorePromise = null;
        }
      });
    this.confirmRestorePromise = promise;
    return promise;
  }

  private async confirmRestoreContext(
    context: PendingRestoreContext,
    existingProjects: Project[],
  ): Promise<void> {
    try {
      await validateLocalMutationRecoveryForFullBackupRestore(
        context.rawBackupData.localState,
        context.ownerUserId,
      );
    } catch (error) {
      if (!this.isRestoreContextCurrent(context)) return;
      this.setRestoreError(
        `本地变更恢复证据校验失败：${error instanceof Error ? error.message : String(error)}`,
      );
      return;
    }
    if (!this.ensureRestoreContextCurrent(context)) return;
    this.restoreStep.set('restoring');
    this.isRestoringFromBackup.set(true);
    let prepared = false;
    let runStarted = false;
    let transaction: Awaited<ReturnType<LocalBackupUiRestoreTransactionService['prepare']>> | null = null;
    let preparedAborted = false;
    try {
      const evidence = context.rawBackupData.localState?.attachmentRestoreHoldRegistry;
      if (evidence !== undefined) {
        // Imported receipts are read-only evidence. Preserve them before touching
        // entities; rollback must not erase evidence of an attempted restore.
        if (typeof evidence !== 'object' || evidence === null
          || !('ownerUserId' in evidence) || evidence.ownerUserId !== context.ownerUserId) {
          throw new Error('附件恢复保护证据的账号不匹配；请保留原始备份核对。');
        }
        this.requireRestoreContextCurrent(context);
        const imported = await this.attachmentRestoreHoldRegistry.importEvidence(evidence, context.ownerUserId);
        this.requireRestoreContextCurrent(context);
        if (imported.rejected > 0 || imported.conflicts > 0) {
          throw new Error('附件恢复保护证据需要核对，已保留原始记录，未开始本地恢复。');
        }
      }
      transaction = await this.restoreTransaction.prepare({
        ownerUserId: context.ownerUserId,
        source: context.source,
        touchedProjectIds: context.data.projects.map(project => project.id),
        retryQueueRestoreItems: Array.isArray(context.rawBackupData.localState?.retryQueue) ? context.rawBackupData.localState.retryQueue : [],
        restoredActionQueueItems: extractBackupActionQueueActionsForRestore(
          context.rawBackupData.localState?.actionQueue,
        ),
        blackBoxBackup: context.rawBackupData,
        captureOfflineCommandStore: context.rawBackupData.localState?.dataSafety?.offlineCommandStore !== undefined
          || hasAttachmentCleanupEvidence({
            metadata: context.rawBackupData.localState?.attachmentCleanupMetadata,
            entries: context.rawBackupData.localState?.attachmentCleanupOutbox,
          }),
      });
      prepared = true;
      this.requireRestoreContextCurrent(context);
      const marker = transaction.marker();
      const attachmentRestoreHold = await this.acquireAttachmentRestoreHold(context, marker);
      await this.markAttachmentHoldRestoreRunning(context, attachmentRestoreHold);
      const operations = this.restoreStages.createOperations({
        ownerUserId: context.ownerUserId,
        data: context.data,
        backup: context.rawBackupData,
        existingProjects,
        actionQueueRestore: transaction.actionQueueRestore,
        verifyRunContext: () => this.requireRestoreContextCurrent(context),
        verifyFinalReadBack: async (_outcome, stageContext) => {
          await stageContext.runWriterMutation('action-queue', async () => {
            this.requireRestoreContextCurrent(context);
            await this.reloadAndVerifyActionQueue(context);
            this.requireRestoreContextCurrent(context);
          });
        },
      });
      runStarted = true;
      const result = await transaction.run(operations);
      if (!await this.finalizeAttachmentHold(context, attachmentRestoreHold, result)) return;
      this.completeRestoreResult(context, result, attachmentRestoreHold);
    } catch (error: unknown) {
      if (prepared && !runStarted && transaction && !preparedAborted) {
        preparedAborted = true;
        await transaction.abortBeforeMutation().catch(abortError => {
          if (this.isRestoreContextCurrent(context)) {
            this.logger.error(
              '本地备份 prepared transaction 清理失败',
              abortError instanceof Error ? abortError.message : String(abortError),
            );
          }
        });
      }
      if (error instanceof RestoreContextChangedError
        || !this.isRestoreContextCurrent(context)) return;
      this.logger.error('从本地备份恢复失败', error instanceof Error ? error.message : String(error));
      this.restoreError.set(error instanceof ActionQueueRestoreReadbackError
        ? 'ActionQueue 读回未完成，恢复事务未完成。请检查恢复状态后再继续操作。'
        : '恢复过程中发生错误');
      this.restoreStep.set('error');
    } finally {
      if (transaction && !runStarted && !preparedAborted) {
        preparedAborted = true;
        await transaction.abortBeforeMutation().catch(abortError => {
          this.logger.error(
            '未开始本地恢复时释放 prepared transaction 失败',
            abortError instanceof Error ? abortError.message : String(abortError),
          );
        });
      }
      this.isRestoringFromBackup.set(false);
      if (this.pendingRestoreContext === context) {
        this.pendingRestoreContext = null;
      }
    }
  }

  private async confirmQueueEscape(context: QueueEscapeFile & RestoreRunContext): Promise<void> {
    const isCurrent = () => this.pendingQueueEscape === context && this.isRestoreRunCurrent(context);
    if (!isCurrent()) { this.queueEscapePreview.set(null); this.setRestoreError('账号或恢复上下文已变化，请重新选择队列恢复包'); return; }
    this.restoreStep.set('restoring'); this.isRestoringFromBackup.set(true);
    try {
      const result = await restoreQueueEscapeFile(context, this.queueBackup, this.actionQueue, isCurrent);
      if (!isCurrent()) return;
      this.queueEscapeEvidenceState.set(result.evidence);
      this.restoreResultMsg.set(`已合并 ${result.restoredCount} 个待同步操作${context.preview.wasFrozen ? '，保持待核对 HOLD' : ''}；原始证据已保留，未执行同步或解除冻结。`);
      this.restoreStep.set('done');
    } catch (error) {
      if (!this.isRestoreRunCurrent(context)) {
        this.queueEscapePreview.set(null);
        this.setRestoreError('账号或恢复上下文已变化；原始包与原账号证据保持隔离');
        return;
      }
      this.setRestoreError(error instanceof Error ? error.message : '队列恢复尚未确认；请保留原始包');
      const evidence = await readLatestQueueEscapeEvidence(context.ownerUserId).catch(() => null);
      if (this.isRestoreRunCurrent(context) && evidence) this.queueEscapeEvidenceState.set(evidence);
    } finally {
      this.isRestoringFromBackup.set(false);
      if (this.pendingQueueEscape === context) this.pendingQueueEscape = null;
    }
  }

  downloadQueueEscapeEvidence(): void {
    const evidence = this.queueEscapeEvidence();
    if (!evidence || evidence.ownerUserId !== this.resolveRestoreOwnerUserId()) return;
    this.downloadDataSafetyBlob(new Blob([evidence.sourceJson], { type: 'application/json' }), evidence.filename);
  }

  async handleExportRetryQueueHoldBundle(): Promise<void> {
    if (this.isRetryQueueHoldBusy()
      || this.retryQueueHoldOperation !== null
      || this.retryQueueHoldStep() !== 'idle') return;
    if (!confirm('证据包会保留本账号在两源中的队列内容，可能包含敏感字段；仅用于本地核对。是否导出？')) return;
    const generation = ++this.retryQueueHoldGeneration;
    const operation = this.beginRetryQueueHoldOperation(
      'export',
      generation,
      this.resolveRestoreOwnerUserId(),
      this.authService.captureAuthIdentityFence(),
    );
    const fence = this.createRetryQueueHoldOwnerFence(operation);
    this.retryQueueHoldError.set('');
    this.retryQueueHoldNotice.set('');
    this.isExportingRetryQueueHold.set(true);
    try {
      const bundle = await captureRetryQueueDualSourceHoldBundle(fence);
      if (!this.isRetryQueueHoldOperationCurrent(operation)) {
        this.abandonRetryQueueHoldOperation(operation, new RetryQueueDualSourceHoldError('owner-fence-changed'));
        return;
      }
      this.downloadDataSafetyBlob(
        new Blob([serializeRetryQueueDualSourceHoldBundle(bundle)], { type: 'application/json' }),
        `nanoflow-retry-queue-dual-source-hold-${createLocalBackupTimestamp()}.json`,
      );
      this.retryQueueHoldNotice.set('本账号证据包已导出。');
    } catch (error) {
      if (this.ownsRetryQueueHoldOperation(operation)) {
        this.retryQueueHoldError.set(this.retryQueueHoldErrorMessage(error));
        this.retryQueueHoldStep.set('error');
      }
    } finally {
      this.releaseRetryQueueHoldOperation(operation);
    }
  }

  async loadRetryQueueHoldPreviewFromFile(file: File): Promise<void> {
    if (this.isRetryQueueHoldBusy() || this.retryQueueHoldOperation !== null) return;
    const generation = ++this.retryQueueHoldGeneration;
    const operation = this.beginRetryQueueHoldOperation(
      'load',
      generation,
      this.resolveRestoreOwnerUserId(),
      this.authService.captureAuthIdentityFence(),
    );
    const fence = this.createRetryQueueHoldOwnerFence(operation);
    this.pendingRetryQueueHold = null;
    this.retryQueueHoldPreview.set(null);
    this.retryQueueHoldNotice.set('');
    this.retryQueueHoldResult.set('');
    this.retryQueueHoldError.set('');
    this.retryQueueHoldStep.set('loading');
    try {
      await assertOwnerFence(fence);
      const rawText = await readBoundedRetryQueueHoldFile(file);
      if (!this.isRetryQueueHoldOperationCurrent(operation)) {
        this.abandonRetryQueueHoldOperation(operation, new RetryQueueDualSourceHoldError('owner-fence-changed'));
        return;
      }
      const decoded = await decodeRetryQueueDualSourceHoldBundle(rawText);
      await assertOwnerFence(fence);
      if (!this.isRetryQueueHoldOperationCurrent(operation)) {
        this.abandonRetryQueueHoldOperation(operation, new RetryQueueDualSourceHoldError('owner-fence-changed'));
        return;
      }
      if (decoded.bundle.ownerUserId !== operation.ownerUserId) {
        throw new RetryQueueDualSourceHoldError('owner-mismatch');
      }
      this.pendingRetryQueueHold = {
        bundle: decoded.bundle,
        summary: decoded.summary,
        generation: operation.generation,
        ownerUserId: operation.ownerUserId,
        authIdentityFence: operation.authIdentityFence,
        savedContentDigest: null,
      };
      this.retryQueueHoldPreview.set(decoded.summary);
      this.retryQueueHoldStep.set('preview');
    } catch (error) {
      if (this.ownsRetryQueueHoldOperation(operation)) {
        this.pendingRetryQueueHold = null;
        this.retryQueueHoldPreview.set(null);
        this.retryQueueHoldError.set(this.retryQueueHoldErrorMessage(error));
        this.retryQueueHoldStep.set('error');
      }
    } finally {
      if (this.ownsRetryQueueHoldOperation(operation)) {
        this.releaseRetryQueueHoldOperation(operation);
        if (this.retryQueueHoldStep() === 'loading') {
          this.pendingRetryQueueHold = null;
          this.retryQueueHoldPreview.set(null);
          this.retryQueueHoldError.set('证据包处理失败；未写回待同步队列。');
          this.retryQueueHoldStep.set('error');
        }
      }
    }
  }

  async confirmRetryQueueHoldRestore(): Promise<void> {
    const pending = this.pendingRetryQueueHold;
    const bundle = pending?.bundle ?? null;
    if (!pending || !bundle || this.retryQueueHoldStep() !== 'preview' || this.retryQueueHoldOperation !== null) return;
    const operation = this.beginRetryQueueHoldOperation(
      'restore',
      pending.generation,
      pending.ownerUserId,
      pending.authIdentityFence,
    );
    const fence = this.createRetryQueueHoldOwnerFence(operation);
    this.retryQueueHoldError.set('');
    this.retryQueueHoldStep.set('restoring');
    try {
      const result = await restoreRetryQueueDualSourceHoldBundle(bundle, fence);
      if (!this.ownsRetryQueueHoldOperation(operation) || this.pendingRetryQueueHold !== pending) return;
      if (!this.isRetryQueueHoldOperationCurrent(operation)) {
        this.abandonRetryQueueHoldOperation(operation, new RetryQueueDualSourceHoldError('owner-fence-changed-after-commit'));
        return;
      }
      pending.savedContentDigest = result.record.contentDigest;
      pending.bundle = null;
      pending.summary = null;
      this.retryQueueHoldResult.set(result.metadataRetained
        ? '隔离区已有相同证据内容，保留首次元数据；未写回待同步队列。'
        : result.status === 'idempotent'
          ? '证据已在隔离待核对区；未写回待同步队列。'
          : '已保留到隔离待核对区；未写回待同步队列。');
      this.retryQueueHoldStep.set('done');
    } catch (error) {
      if (this.ownsRetryQueueHoldOperation(operation) && this.pendingRetryQueueHold === pending) {
        this.retryQueueHoldError.set(this.retryQueueHoldErrorMessage(error));
        this.retryQueueHoldStep.set('error');
      }
    } finally {
      this.releaseRetryQueueHoldOperation(operation);
    }
  }

  async handleDownloadRetryQueueHoldBundle(): Promise<void> {
    const pending = this.pendingRetryQueueHold;
    const contentDigest = pending?.savedContentDigest ?? null;
    if (!pending || !contentDigest || this.retryQueueHoldOperation !== null) return;
    const operation = this.beginRetryQueueHoldOperation(
      'reexport',
      pending.generation,
      pending.ownerUserId,
      pending.authIdentityFence,
    );
    const fence = this.createRetryQueueHoldOwnerFence(operation);
    try {
      await assertOwnerFence(fence);
      if (!this.isRetryQueueHoldOperationCurrent(operation)) {
        this.abandonRetryQueueHoldOperation(operation, new RetryQueueDualSourceHoldError('owner-fence-changed'));
        return;
      }
      const record = await readRetryQueueDualSourceHoldRecord(contentDigest, fence);
      if (!record) throw new RetryQueueDualSourceHoldError('hold-store-conflict');
      if (!this.isRetryQueueHoldOperationCurrent(operation)) {
        this.abandonRetryQueueHoldOperation(operation, new RetryQueueDualSourceHoldError('owner-fence-changed'));
        return;
      }
      const exported = await serializeRetryQueueDualSourceHoldRecordForExport(record);
      await assertOwnerFence(fence);
      if (!this.isRetryQueueHoldOperationCurrent(operation)) {
        this.abandonRetryQueueHoldOperation(operation, new RetryQueueDualSourceHoldError('owner-fence-changed'));
        return;
      }
      this.downloadDataSafetyBlob(
        new Blob([exported], { type: 'application/json' }),
        `nanoflow-retry-queue-dual-source-hold-${createLocalBackupTimestamp()}.json`,
      );
      this.retryQueueHoldResult.set('原件已重新导出；未写回待同步队列。');
    } catch (error) {
      if (this.ownsRetryQueueHoldOperation(operation) && this.pendingRetryQueueHold === pending) {
        this.retryQueueHoldError.set(this.retryQueueHoldErrorMessage(error));
        this.retryQueueHoldStep.set('error');
      }
    } finally {
      this.releaseRetryQueueHoldOperation(operation);
    }
  }

  async toggleRetryQueueHoldSavedList(): Promise<void> {
    const saved = this.retryQueueHoldSaved();
    const internal = this.retryQueueHoldSavedState();
    const identityChanged = internal.open
      && (internal.ownerUserId !== this.resolveRestoreOwnerUserId()
        || internal.authIdentityFence !== this.authService.captureAuthIdentityFence());
    if (saved.open) {
      this.closeRetryQueueHoldSavedList();
      if (!identityChanged) return;
    }
    if (this.retryQueueHoldOperation !== null
      || this.retryQueueHoldStep() === 'loading'
      || this.retryQueueHoldStep() === 'restoring') return;
    await this.loadRetryQueueHoldSavedPage(null, false);
  }

  async loadMoreRetryQueueHoldSaved(): Promise<void> {
    const saved = this.retryQueueHoldSaved();
    if (!saved.open
      || !saved.nextCursor
      || saved.loading
      || saved.exportingContentDigest !== null
      || this.retryQueueHoldOperation !== null) return;
    await this.loadRetryQueueHoldSavedPage(saved.nextCursor, true);
  }

  closeRetryQueueHoldSavedList(): void {
    if (this.retryQueueHoldOperation?.kind === 'saved-export') return;
    if (this.retryQueueHoldOperation?.kind === 'saved-list') {
      this.retryQueueHoldOperation = null;
    }
    this.retryQueueHoldSavedState.set(emptyRetryQueueHoldSavedListInternalState());
  }

  async exportSavedRetryQueueHoldRecord(contentDigest: string): Promise<void> {
    if (typeof contentDigest !== 'string'
      || !/^sha256:[a-f0-9]{64}$/.test(contentDigest)
      || this.retryQueueHoldOperation !== null) return;
    const operation = this.beginRetryQueueHoldOperation(
      'saved-export',
      this.retryQueueHoldGeneration,
      this.resolveRestoreOwnerUserId(),
      this.authService.captureAuthIdentityFence(),
    );
    const fence = this.createRetryQueueHoldOwnerFence(operation);
    this.updateRetryQueueHoldSaved({
      exportingContentDigest: contentDigest,
      error: '',
      notice: '',
    });
    try {
      const record = await readRetryQueueDualSourceHoldRecord(contentDigest, fence);
      if (!record) throw new RetryQueueDualSourceHoldError('hold-store-conflict');
      if (!this.isRetryQueueHoldOperationCurrent(operation)) {
        this.abandonSavedRetryQueueHoldList(operation, new RetryQueueDualSourceHoldError('owner-fence-changed'));
        return;
      }
      const exported = await serializeRetryQueueDualSourceHoldRecordForExport(record);
      await assertOwnerFence(fence);
      if (!this.isRetryQueueHoldOperationCurrent(operation)) {
        this.abandonSavedRetryQueueHoldList(operation, new RetryQueueDualSourceHoldError('owner-fence-changed'));
        return;
      }
      this.downloadDataSafetyBlob(
        new Blob([exported], { type: 'application/json' }),
        `nanoflow-retry-queue-dual-source-hold-${createLocalBackupTimestamp()}.json`,
      );
      this.updateRetryQueueHoldSaved({
        exportingContentDigest: null,
        notice: '已核对并导出原包；未写回待同步队列。',
      });
    } catch (error) {
      if (this.ownsRetryQueueHoldOperation(operation)) {
        const message = this.retryQueueHoldSavedErrorMessage(error);
        if (this.isRetryQueueHoldOwnerLoss(error)) {
          this.resetRetryQueueHoldSavedForOwnerLoss(message);
        } else {
          this.updateRetryQueueHoldSaved({
            exportingContentDigest: null,
            error: message,
          });
        }
      }
    } finally {
      this.releaseRetryQueueHoldOperation(operation);
    }
  }

  private async loadRetryQueueHoldSavedPage(
    cursor: string | null,
    append: boolean,
  ): Promise<void> {
    if (this.retryQueueHoldOperation !== null) return;
    const operation = this.beginRetryQueueHoldOperation(
      'saved-list',
      this.retryQueueHoldGeneration,
      this.resolveRestoreOwnerUserId(),
      this.authService.captureAuthIdentityFence(),
    );
    const fence = this.createRetryQueueHoldOwnerFence(operation);
    if (append) {
      this.updateRetryQueueHoldSaved({ loading: true, error: '', notice: '' });
    } else {
      this.retryQueueHoldSavedState.set({
        ...emptyRetryQueueHoldSavedListState(),
        open: true,
        loading: true,
        ownerUserId: operation.ownerUserId,
        authIdentityFence: operation.authIdentityFence,
      });
    }
    try {
      const page = await listRetryQueueDualSourceHoldDigests(fence, {
        limit: RETRY_QUEUE_DUAL_SOURCE_HOLD_LIST_DEFAULT_LIMIT,
        cursor,
      });
      if (!this.isRetryQueueHoldOperationCurrent(operation)) {
        this.abandonSavedRetryQueueHoldList(operation, new RetryQueueDualSourceHoldError('owner-fence-changed'));
        return;
      }
      const current = this.retryQueueHoldSavedState();
      this.updateRetryQueueHoldSaved({
        items: append ? [...current.items, ...page.digests] : page.digests,
        nextCursor: page.nextCursor,
        loading: false,
      });
    } catch (error) {
      if (this.ownsRetryQueueHoldOperation(operation)) {
        const message = this.retryQueueHoldSavedErrorMessage(error);
        if (this.isRetryQueueHoldOwnerLoss(error)) {
          this.resetRetryQueueHoldSavedForOwnerLoss(message);
        } else {
          this.updateRetryQueueHoldSaved({ loading: false, error: message });
        }
      }
    } finally {
      this.releaseRetryQueueHoldOperation(operation);
    }
  }

  private updateRetryQueueHoldSaved(patch: Partial<RetryQueueHoldSavedListState>): void {
    this.retryQueueHoldSavedState.update(state => ({ ...state, ...patch }));
  }

  private abandonSavedRetryQueueHoldList(
    operation: RetryQueueHoldOperation,
    error: RetryQueueDualSourceHoldError,
  ): void {
    if (!this.ownsRetryQueueHoldOperation(operation)) return;
    const message = this.retryQueueHoldSavedErrorMessage(error);
    if (this.isRetryQueueHoldOwnerLoss(error)) {
      this.resetRetryQueueHoldSavedForOwnerLoss(message);
      return;
    }
    this.updateRetryQueueHoldSaved({
      loading: false,
      exportingContentDigest: null,
      error: message,
    });
  }

  private isRetryQueueHoldOwnerLoss(error: unknown): boolean {
    return error instanceof RetryQueueDualSourceHoldError
      && (error.code === 'owner-fence-changed' || error.code === 'owner-mismatch');
  }

  private resetRetryQueueHoldSavedForOwnerLoss(message: string): void {
    this.retryQueueHoldSavedState.set({
      ...emptyRetryQueueHoldSavedListState(),
      open: true,
      error: message,
      ownerUserId: this.resolveRestoreOwnerUserId(),
      authIdentityFence: this.authService.captureAuthIdentityFence(),
    });
  }

  private retryQueueHoldSavedErrorMessage(error: unknown): string {
    if (error instanceof RetryQueueDualSourceHoldError) {
      switch (error.code) {
        case 'owner-fence-changed':
        case 'owner-mismatch':
          return '账号或会话已变化；已清空旧账号列表，未导出任何内容。';
        case 'digest-mismatch':
          return '已保存原件摘要校验失败；未导出任何内容。';
        case 'invalid-bundle':
        case 'non-canonical-bundle':
          return '已保存原件结构校验失败；未导出任何内容。';
        case 'bundle-too-large':
        case 'source-too-large':
        case 'decode-budget-exceeded':
          return '已保存原件超过安全读取上限；未导出任何内容。';
        case 'hold-store-unavailable':
          return '已保存记录暂不可读取；未导出任何内容。';
        case 'hold-store-conflict':
          return '已保存记录损坏、缺失或发生变化；未导出任何内容。';
        case 'hold-store-commit-unknown':
          return '已保存记录状态未能确认；未导出任何内容。';
        default:
          return '读取已保存记录失败；未导出任何内容。';
      }
    }
    return '读取已保存记录失败；未导出任何内容。';
  }
  cancelRetryQueueHold(): void {
    if (this.retryQueueHoldStep() === 'restoring'
      || this.retryQueueHoldOperation?.kind === 'restore') return;
    this.retryQueueHoldGeneration += 1;
    this.retryQueueHoldOperation = null;
    this.isExportingRetryQueueHold.set(false);
    this.pendingRetryQueueHold = null;
    this.retryQueueHoldStep.set('idle');
    this.retryQueueHoldPreview.set(null);
    this.retryQueueHoldNotice.set('');
    this.retryQueueHoldResult.set('');
    this.retryQueueHoldError.set('');
    this.retryQueueHoldSavedState.set(emptyRetryQueueHoldSavedListInternalState());
  }

  private beginRetryQueueHoldOperation(
    kind: RetryQueueHoldOperationKind,
    generation: number,
    ownerUserId: string,
    authIdentityFence: string,
  ): RetryQueueHoldOperation {
    const operation = Object.freeze({ kind, generation, ownerUserId, authIdentityFence });
    this.retryQueueHoldOperation = operation;
    return operation;
  }

  private ownsRetryQueueHoldOperation(operation: RetryQueueHoldOperation): boolean {
    return this.retryQueueHoldOperation === operation;
  }

  private isRetryQueueHoldOperationCurrent(operation: RetryQueueHoldOperation): boolean {
    return this.ownsRetryQueueHoldOperation(operation)
      && operation.generation === this.retryQueueHoldGeneration
      && operation.ownerUserId === this.resolveRestoreOwnerUserId()
      && operation.authIdentityFence === this.authService.captureAuthIdentityFence();
  }

  private releaseRetryQueueHoldOperation(operation: RetryQueueHoldOperation): void {
    if (!this.ownsRetryQueueHoldOperation(operation)) return;
    this.retryQueueHoldOperation = null;
    if (operation.kind === 'export') this.isExportingRetryQueueHold.set(false);
  }

  private abandonRetryQueueHoldOperation(
    operation: RetryQueueHoldOperation,
    error: RetryQueueDualSourceHoldError,
  ): void {
    if (!this.ownsRetryQueueHoldOperation(operation)) return;
    this.releaseRetryQueueHoldOperation(operation);
    this.pendingRetryQueueHold = null;
    this.retryQueueHoldPreview.set(null);
    this.retryQueueHoldError.set(this.retryQueueHoldErrorMessage(error));
    this.retryQueueHoldStep.set('error');
  }

  private createRetryQueueHoldOwnerFence(
    operation: RetryQueueHoldOperation,
  ): RetryQueueDualSourceHoldOwnerFence {
    const epoch = Math.max(1, operation.generation);
    return createRetryQueueDualSourceHoldOwnerFence({
      ownerUserId: operation.ownerUserId,
      authIdentityFence: operation.authIdentityFence,
      epoch,
      verify: captured => this.isRetryQueueHoldOperationCurrent(operation)
        && captured.ownerUserId === operation.ownerUserId
        && captured.authIdentityFence === operation.authIdentityFence
        && captured.epoch === epoch,
    });
  }
  private retryQueueHoldErrorMessage(error: unknown): string {
    if (error instanceof RetryQueueDualSourceRawSnapshotError) {
      return '证据源读取失败或结构异常；未生成或写入证据包。';
    }
    if (!(error instanceof RetryQueueDualSourceHoldError)) {
      return '证据包处理失败；未写回待同步队列。';
    }
    switch (error.code) {
      case 'owner-fence-changed-after-commit':
        return '证据已写入原账号隔离待核对区，但账号或会话已变化；未写回待同步队列。';
      case 'owner-fence-changed':
        return '账号或会话已变化；证据不会重绑到新账号，未写回待同步队列。';
      case 'owner-mismatch':
        return '证据包属于其他账号；未重绑账号。';
      case 'digest-mismatch':
        return '证据包摘要校验失败；未写入隔离区或待同步队列。';
      case 'invalid-bundle':
      case 'non-canonical-bundle':
        return '证据包结构校验失败；未写入隔离区或待同步队列。';
      case 'local-storage-unparseable':
        return 'localStorage 原文无法解析；未生成或写入完整证据包。';
      case 'snapshot-incomplete':
        return '证据源读取不完整；未生成或写入完整证据包。';
      case 'bundle-too-large':
      case 'source-too-large':
      case 'decode-budget-exceeded':
        return '证据包超过安全读取上限；未写入隔离区或待同步队列。';
      case 'hold-store-unavailable':
      case 'hold-store-conflict':
        return '隔离待核对区暂不可用或存在冲突；未写回待同步队列。';
      case 'hold-store-commit-unknown':
        return '隔离区写入结果未知；原证据仍保留，未写回待同步队列。请打开已保存列表核对。';
      default:
        return '证据包校验未通过；未写入隔离区或待同步队列。';
    }
  }

  /** 取消/关闭恢复面板 */
  cancelRestore(): void {
    if (this.isRestoringFromBackup()) return;
    this.restoreGeneration += 1;
    this.restoreStep.set('idle');
    this.restoreBackupFiles.set([]);
    this.restoreSelectedIndex.set(-1);
    this.restorePreview.set(null);
    this.pendingRestoreContext = null;
    this.pendingQueueEscape = null; this.queueEscapePreview.set(null);
  }

  backFromRestorePreview(): void {
    if (this.isRestoringFromBackup()) return;
    if (this.restoreOrigin() === 'file') {
      this.cancelRestore();
      return;
    }
    this.restoreStep.set('list');
  }

  private async loadRestorePreviewRun(
    run: RestoreRunContext,
    fileName: string,
    existingProjects: Project[],
  ): Promise<void> {
    const file = await this.localBackupService.readBackupFile(fileName);
    if (!this.isRestoreRunCurrent(run)) return;
    if (!file) {
      this.setRestoreError('无法读取备份文件');
      return;
    }

    await this.loadRestorePreviewFileRun(run, file, existingProjects);
  }

  private async loadRestorePreviewFileRun(
    run: RestoreRunContext,
    file: File,
    existingProjects: Project[],
  ): Promise<void> {
    const captured = await captureRestoreFileSnapshot(file);
    if (!this.isRestoreRunCurrent(run)) return;
    if (this.previewQueueEscape(run, captured, file.name)) return;
    const rawBackupData = await this.readBackupDataFromFile(captured.file);
    if (!this.isRestoreRunCurrent(run)) return;
    const validation = await this.importService.validateFile(captured.file);
    if (!this.isRestoreRunCurrent(run)) return;
    if (!validation.valid || !validation.data) {
      this.setRestoreError(`验证失败：${validation.error ?? '未知错误'}`);
      return;
    }
    const ownerScopeError = this.getRestoreOwnerScopeError(rawBackupData, run.ownerUserId);
    if (ownerScopeError) {
      this.restorePreview.set(null);
      this.setRestoreError(ownerScopeError);
      return;
    }

    const metadataCounts = await this.previewDataSafetyMetadata(run, rawBackupData);
    if (!metadataCounts) return;

    const preview = await this.importService.generatePreview(validation.data, existingProjects);
    if (!this.isRestoreRunCurrent(run)) return;
    if (!rawBackupData) {
      this.setRestoreError('该文件不是包含完整本地状态的 NanoFlow 备份，无法进入安全恢复事务。');
      return;
    }
    this.pendingRestoreContext = {
      ...run,
      data: validation.data,
      rawBackupData,
      source: {
        kind: 'local-file',
        reference: file.name || null,
        checksum: captured.sourceDigest,
      },
    };
    this.restorePreview.set({
      projects: preview.projects.length,
      tasks: preview.projects.reduce((sum, project) => sum + project.taskCount, 0),
      connections: preview.projects.reduce((sum, project) => sum + project.connectionCount, 0),
      ...this.buildLocalStateRestorePreview(rawBackupData, metadataCounts),
    });
    this.restoreStep.set('preview');
  }

  private previewQueueEscape(run: RestoreRunContext, captured: { sourceJson: string; sourceDigest: string }, filename: string): boolean {
    const queueEscape = previewQueueEscapeFile(captured.sourceJson, captured.sourceDigest, filename, run.ownerUserId);
    if (!queueEscape) return false;
    this.pendingQueueEscape = { ...queueEscape, ...run };
    this.queueEscapePreview.set(queueEscape.preview);
    this.queueEscapeEvidenceState.set(queueEscapeEvidenceForFile(queueEscape));
    this.restoreStep.set('preview');
    return true;
  }

  private async previewDataSafetyMetadata(
    run: RestoreRunContext,
    backupData: BackupData | null,
  ): Promise<DataSafetyMetadataRestoreCounts | null> {
    if (!backupData?.localState?.dataSafety) {
      return emptyDataSafetyMetadataRestoreCounts();
    }
    let counts: DataSafetyMetadataRestoreCounts | null = null;
    try {
      const metadataPlan = await this.metadataRestore.preview(backupData, run.ownerUserId);
      if (this.isRestoreRunCurrent(run)) counts = metadataPlan.counts;
    } catch (error) {
      if (this.isRestoreRunCurrent(run)) {
        const message = error instanceof Error ? error.message : String(error);
        this.logger.error('本地备份数据安全元数据校验失败', message);
        this.setRestoreError(`数据安全元数据校验失败：${message}`);
      }
    }
    return counts;
  }

  private isDataSafetyExportRunCurrent(generation: number, ownerUserId: string): boolean {
    return generation === this.dataSafetyExportGeneration
      && ownerUserId === this.resolveRestoreOwnerUserId();
  }

  private downloadDataSafetyBlob(blob: Blob, filename: string): void {
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = filename;
    anchor.style.display = 'none';
    document.body.appendChild(anchor);
    try {
      anchor.click();
    } finally {
      anchor.remove();
      URL.revokeObjectURL(url);
    }
  }

  private beginRestoreRun(): RestoreRunContext {
    this.restoreGeneration += 1;
    this.pendingRestoreContext = null;
    this.pendingQueueEscape = null; this.queueEscapePreview.set(null);
    return {
      generation: this.restoreGeneration,
      ownerUserId: this.resolveRestoreOwnerUserId(),
      authIdentityFence: this.authService.captureAuthIdentityFence(),
    };
  }

  private isRestoreRunCurrent(run: RestoreRunContext): boolean {
    return run.generation === this.restoreGeneration
      && run.ownerUserId === this.resolveRestoreOwnerUserId()
      && run.authIdentityFence === this.authService.captureAuthIdentityFence();
  }

  private ensureRestoreContextCurrent(context: PendingRestoreContext): boolean {
    if (this.isRestoreContextCurrent(context)) return true;
    if (this.pendingRestoreContext === context) {
      this.pendingRestoreContext = null;
    }
    this.restorePreview.set(null);
    this.restoreError.set('恢复已停止：当前账号或恢复上下文已变化，请重新选择备份。');
    this.restoreStep.set('error');
    return false;
  }

  private requireRestoreContextCurrent(context: PendingRestoreContext): void {
    if (!this.isRestoreContextCurrent(context)) throw new RestoreContextChangedError();
  }

  private isRestoreContextCurrent(context: PendingRestoreContext): boolean {
    return this.pendingRestoreContext === context && this.isRestoreRunCurrent(context);
  }

  private async reloadAndVerifyActionQueue(context: PendingRestoreContext): Promise<void> {
    try {
      this.requireRestoreContextCurrent(context);
      this.actionQueue.clearCurrentView();
      const [queueSnapshot, deadLetters] = await Promise.all([
        this.queueBackup.restoreQueueSnapshot(context.ownerUserId),
        this.queueBackup.restoreDeadLetters(context.ownerUserId),
      ]);
      this.requireRestoreContextCurrent(context);
      if (!queueSnapshot) {
        throw new ActionQueueRestoreReadbackError('V2 queue snapshot could not be read');
      }

      const durableQueue = queueSnapshot.recordFound ? queueSnapshot.actions : [];
      const mirrorQueue = readOwnerQueueSnapshot(context.ownerUserId);
      if (!mirrorQueue || !haveSameQueuedActionRestoreSnapshots(
        mirrorQueue as QueuedAction[],
        durableQueue,
      )) {
        throw new ActionQueueRestoreReadbackError('owner-scoped queue mirror did not match its V2 record');
      }

      await this.actionQueue.reloadFromStorageForCurrentOwner();
      this.requireRestoreContextCurrent(context);
      if (this.actionQueue.getCurrentOwnerStorageLoadState() !== 'loaded') {
        throw new ActionQueueRestoreReadbackError('owner storage reload did not reach loaded state');
      }

      const memoryQueue = this.actionQueue.pendingActions();
      const queueMatches = queueSnapshot.recordFound
        ? haveSameQueuedActionRestoreSnapshots(memoryQueue, durableQueue)
        : memoryQueue.length === 0
          && readOwnerQueueSnapshot(context.ownerUserId)?.length === 0;
      if (!queueMatches) {
        throw new ActionQueueRestoreReadbackError('pending queue did not match its V2 record');
      }

      const expectedDeadLetters = deadLetters ?? readOwnerDeadLetterSnapshot(context.ownerUserId);
      if (!expectedDeadLetters
        || stableSerialize(this.actionQueue.deadLetterQueue()) !== stableSerialize(expectedDeadLetters)) {
        throw new ActionQueueRestoreReadbackError('dead-letter queue did not match durable storage');
      }
    } catch (error) {
      if (error instanceof RestoreContextChangedError) throw error;
      if (this.isRestoreContextCurrent(context)) {
        try {
          if (this.actionQueue.getCurrentOwnerStorageLoadState() !== 'unknown') {
            this.actionQueue.clearCurrentView();
          }
        } catch (clearError) {
          this.logger.error('ActionQueue read-back failure could not freeze the current owner view',
            clearError instanceof Error ? clearError.message : String(clearError));
        }
      }
      if (error instanceof ActionQueueRestoreReadbackError) throw error;
      throw new ActionQueueRestoreReadbackError('owner ActionQueue reload failed');
    }
  }

  private completeSuccessfulRestore(
    context: PendingRestoreContext,
    importedCount: number,
    restoreCounts: RestoredLocalStateCounts,
  ): void {
    if (!this.ensureRestoreContextCurrent(context)) return;
    this.restoreResultMsg.set(this.buildRestoreSuccessMessage(importedCount, restoreCounts));
    this.restoreStep.set('done');
  }

  private completeRestoreResult(
    context: PendingRestoreContext,
    result: LocalBackupUiRestoreStageProtocolResult,
    attachmentHold: { missingCount: number; objectCount: number },
  ): void {
    // Presence metadata is not proof of bytes nor of a remote publish: any held
    // object keeps the restore pending instead of reporting full success.
    if (result.status === 'completed' && attachmentHold.objectCount > 0) {
      if (!this.ensureRestoreContextCurrent(context)) return;
      this.attachmentRestoreHoldStatus.set('held');
      this.restoreResultMsg.set('本地已恢复，附件待确认');
      this.restoreStep.set('done');
      return;
    }
    if (result.status === 'completed') {
      const importedCount = readStageCount(result.stageResults['projects']);
      this.completeSuccessfulRestore(context, importedCount, {
        attachmentUploads: readStageCount(result.stageResults['attachment-outbox']),
        actionQueue: readStageCount(result.stageResults['action-queue']),
        retryQueue: readStageCount(result.stageResults['retry-queue']),
        deadLetters: readStageCount(result.stageResults['dead-letters']),
        conflicts: readStageCount(result.stageResults['conflicts']),
        ...readMetadataCounts(result.stageResults['metadata']),
      });
      return;
    }
    if (result.status === 'rolled-back') {
      const detail = result.error instanceof ActionQueueRestoreReadbackError
        ? '队列内存与持久化读回不一致'
        : formatRestoreError(result.error);
      this.setRestoreError(`恢复失败，已恢复到写入前状态：${detail}`);
      return;
    }
    const reason = result.ownershipLost
      ? '恢复所有权已丢失'
      : '恢复或回滚未能完成';
    this.setRestoreError(`${reason}；安全标记和写入冻结已保留，请勿继续编辑，等待恢复接管。`);
  }

  private async acquireAttachmentRestoreHold(
    context: PendingRestoreContext,
    marker: LocalBackupUiRestoreMarker,
  ): Promise<AttachmentHoldOutcome> {
    const runId = marker.runId;
    const tasks = collectRestoreHoldTasks(context.rawBackupData);
    const registryRequired = tasks.some(task => task.attachments.length > 0);
    this.attachmentRestoreHoldStatus.set('acquiring');
    this.requireRestoreContextCurrent(context);
    if (registryRequired) await this.beginAttachmentHoldIntent(context, marker);
    const hold = await this.attachmentRestoreHold.acquireBatchedRun({
      ownerUserId: context.ownerUserId,
      runId,
      authFence: context.authIdentityFence,
      tasks,
    });
    this.requireRestoreContextCurrent(context);
    return this.resolveAttachmentHoldAcquire(context, runId, hold, registryRequired);
  }

  private async beginAttachmentHoldIntent(
    context: PendingRestoreContext,
    marker: LocalBackupUiRestoreMarker,
  ): Promise<void> {
    try {
      await this.attachmentRestoreHoldRegistry.begin({
        ownerUserId: context.ownerUserId,
        runId: marker.runId,
        actionQueueRestoreRunId: marker.actionQueueRestoreIdentity.restoreRunId,
        sourceKind: marker.source.kind,
        sourceChecksum: marker.source.checksum,
        authFence: context.authIdentityFence,
      });
    } catch (error) {
      this.attachmentRestoreHoldStatus.set('unknown');
      throw new Error('附件保护意图未能持久记录，未开始本地恢复', { cause: error });
    }
  }

  private async resolveAttachmentHoldAcquire(
    context: PendingRestoreContext,
    runId: string,
    hold: AttachmentRestoreHoldRunResult,
    registryRequired: boolean,
  ): Promise<AttachmentHoldOutcome> {
    if (hold.kind === 'not-required') {
      if (registryRequired) {
        const recorded = await this.recordAttachmentHoldAcquire(
          context, runId, { kind: 'not-required' }, true,
        );
        if (!recorded) {
          this.attachmentRestoreHoldStatus.set('unknown');
          throw new Error('附件保护记录未确认，未开始本地恢复');
        }
      }
      this.attachmentRestoreHoldStatus.set('idle');
      return { missingCount: 0, objectCount: 0, registryRunId: null };
    }
    if (hold.kind !== 'held') {
      await this.preserveUnconfirmedAttachmentHold(context, runId, hold, registryRequired);
      throw new Error('附件恢复保护未确认，未开始本地恢复');
    }
    if (registryRequired) {
      const recorded = await this.recordAttachmentHoldAcquire(context, runId, {
        kind: 'held',
        runId,
        payloadDigest: hold.payloadDigest,
        objectCount: hold.objectCount,
        missingCount: hold.missingCount,
        batchCount: hold.batchCount,
      }, true);
      if (!recorded) {
        this.attachmentRestoreHoldStatus.set('unknown');
        throw new Error('附件保护记录未确认，未开始本地恢复');
      }
    }
    this.attachmentRestoreHoldStatus.set('held');
    return {
      missingCount: hold.missingCount,
      objectCount: hold.objectCount,
      registryRunId: registryRequired ? runId : null,
    };
  }

  private async preserveUnconfirmedAttachmentHold(
    context: PendingRestoreContext,
    runId: string,
    hold: Extract<AttachmentRestoreHoldRunResult, { kind: 'unknown' }>,
    registryRequired: boolean,
  ): Promise<void> {
    this.attachmentRestoreHoldStatus.set('unknown');
    // A timeout or partial acquire may already hold objects server-side. Keep the
    // run and completed-batch evidence discoverable instead of hiding the hold.
    this.recordUnconfirmedAttachmentHoldRun(context.ownerUserId, runId, hold.reason, {
      completedBatches: hold.completedBatches,
      totalBatches: hold.totalBatches,
      failedBatchIndex: hold.failedBatchIndex,
    });
    if (!registryRequired) return;
    await this.recordAttachmentHoldAcquire(context, runId, {
      kind: 'unknown',
      reason: hold.reason,
      runId,
      completedBatches: hold.completedBatches,
      totalBatches: hold.totalBatches,
      failedBatchIndex: hold.failedBatchIndex,
    }, false);
  }

  private async finalizeAttachmentHold(
    context: PendingRestoreContext,
    hold: AttachmentHoldOutcome,
    result: LocalBackupUiRestoreStageProtocolResult,
  ): Promise<boolean> {
    if (!this.isRestoreContextCurrent(context)) {
      await this.recordAttachmentHoldOutcome(context, hold, 'ownership-lost');
      return false;
    }
    // The transaction owns terminal evidence while its journal still fences
    // writers. Repeating it here can race newly resumed edits or manufacture a
    // late rollback conflict. Only ownership loss outside that path is recorded.
    if (result.status === 'blocked' && result.ownershipLost) {
      await this.recordAttachmentHoldOutcome(context, hold, 'ownership-lost');
    }
    if (result.status === 'blocked') this.attachmentRestoreHoldStatus.set('unknown');
    return true;
  }

  private async recordAttachmentHoldAcquire(
    context: PendingRestoreContext,
    runId: string,
    result: AttachmentRestoreHoldRegistryAcquireResult,
    fatal: boolean,
  ): Promise<boolean> {
    try {
      await this.attachmentRestoreHoldRegistry.recordAcquire({
        ownerUserId: context.ownerUserId,
        runId,
        authFence: context.authIdentityFence,
        result,
      });
      return true;
    } catch (error) {
      this.logger.error('附件保护获取结果记录失败', error instanceof Error ? error.message : String(error));
      return !fatal;
    }
  }

  private async markAttachmentHoldRestoreRunning(
    context: PendingRestoreContext,
    hold: AttachmentHoldOutcome,
  ): Promise<void> {
    if (!hold.registryRunId) return;
    try {
      await this.attachmentRestoreHoldRegistry.markRestoreRunning(
        context.ownerUserId,
        hold.registryRunId,
        context.authIdentityFence,
      );
    } catch (error) {
      this.attachmentRestoreHoldStatus.set('unknown');
      throw new Error('附件保护恢复状态未能持久记录，未开始本地恢复', { cause: error });
    }
  }

  private async recordAttachmentHoldOutcome(
    context: PendingRestoreContext,
    hold: AttachmentHoldOutcome,
    outcome: 'restored-local' | 'rolled-back' | 'ownership-lost' | null,
  ): Promise<boolean> {
    if (!hold.registryRunId || outcome === null) return true;
    try {
      await this.attachmentRestoreHoldRegistry.recordRestoreOutcome({
        ownerUserId: context.ownerUserId,
        runId: hold.registryRunId,
        authFence: context.authIdentityFence,
        outcome,
      });
      return true;
    } catch (error) {
      this.logger.error('附件保护恢复结果记录失败', error instanceof Error ? error.message : String(error));
      return false;
    }
  }

  /**
   * A durable hold may already exist server-side even when the client never got a
   * reply (timeout / transport failure). Without a marker the run would be
   * invisible and unexplainable, so record it as legacy fallback evidence before
   * surfacing the error. The registry is authoritative; this list is never
   * truncated and malformed raw bytes are preserved untouched.
   */
  private recordUnconfirmedAttachmentHoldRun(
    ownerUserId: string,
    runId: string,
    reason: string,
    progress?: { completedBatches: number; totalBatches: number; failedBatchIndex: number | null },
  ): void {
    try {
      const key = 'nanoflow:attachment-restore-hold-runs:' + ownerUserId;
      const registry = this.readHoldRunRegistry(key);
      if (!registry.writable) {
        this.logger.error('附件恢复保护 run 标记原始证据无法解析，保持原值不覆盖', key);
        return;
      }
      const next = registry.entries.filter(entry => entry.runId !== runId);
      next.push({
        runId,
        reason,
        recordedAt: new Date().toISOString(),
        ...(progress ? progress : {}),
      });
      localStorage.setItem(key, JSON.stringify(next));
    } catch (error) {
      this.logger.error('无法记录附件恢复保护 run 标记', error instanceof Error ? error.message : String(error));
    }
  }

  private readHoldRunRegistry(key: string): {
    entries: Array<{
      runId: string;
      reason: string;
      recordedAt: string;
      completedBatches?: number;
      totalBatches?: number;
      failedBatchIndex?: number | null;
    }>;
    writable: boolean;
  } {
    try {
      const raw = localStorage.getItem(key);
      if (!raw) return { entries: [], writable: true };
      const parsed = JSON.parse(raw) as unknown;
      if (!Array.isArray(parsed)) return { entries: [], writable: false };
      const entries = parsed.filter((entry): entry is {
        runId: string;
        reason: string;
        recordedAt: string;
        completedBatches?: number;
        totalBatches?: number;
        failedBatchIndex?: number | null;
      } => {
        if (!entry || typeof entry !== 'object') return false;
        const record = entry as Record<string, unknown>;
        return typeof record['runId'] === 'string' && typeof record['reason'] === 'string'
          && typeof record['recordedAt'] === 'string';
      });
      return { entries, writable: entries.length === parsed.length };
    } catch {
      return { entries: [], writable: false };
    }
  }

  private setRestoreError(message: string): void {
    this.restoreError.set(message);
    this.restoreStep.set('error');
  }

  private async readBackupDataFromFile(file: File): Promise<BackupData | null> {
    let parsed: unknown;
    let parseFailed = false;
    try {
      parsed = JSON.parse(await file.text()) as unknown;
    } catch {
      // Malformed local backup files keep the UI contract: null triggers the restore error state.
      parseFailed = true;
    }
    if (parseFailed || !parsed || typeof parsed !== 'object') return null;

    const candidate = parsed as Record<string, unknown>;
    if (typeof candidate['payloadVersion'] !== 'string' || !candidate['localState']) return null;
    return parsed as BackupData;
  }

  private buildLocalStateRestorePreview(
    backupData: BackupData | null,
    metadataCounts?: DataSafetyMetadataRestoreCounts,
  ): Omit<LocalBackupRestorePreview, 'projects' | 'tasks' | 'connections'> {
    const localState = backupData?.localState;
    return {
      attachmentUploads: backupData
        ? countRestorableAttachmentUploadsFromBackup(backupData)
        : 0,
      actionQueue: this.countActionQueue(localState?.actionQueue),
      retryQueue: this.countArray(localState?.retryQueue),
      deadLetters: this.countArray(localState?.deadLetters),
      conflicts: this.countArray(localState?.conflicts),
      ...(metadataCounts ?? emptyDataSafetyMetadataRestoreCounts()),
    };
  }

  private countArray(source: unknown): number {
    return Array.isArray(source) ? source.length : 0;
  }

  private countActionQueue(source: unknown): number {
    if (Array.isArray(source)) {
      return source.length;
    }
    if (!source || typeof source !== 'object') {
      return 0;
    }

    const record = source as Record<string, unknown>;
    if (Array.isArray(record['actions'])) {
      return record['actions'].length;
    }
    if (Array.isArray(record['queue'])) {
      return record['queue'].length;
    }
    return 0;
  }

  private resolveRestoreOwnerUserId(): string {
    return this.authService.currentUserId() ?? AUTH_CONFIG.LOCAL_MODE_USER_ID;
  }

  private getRestoreOwnerScopeError(
    backupData: BackupData | null,
    currentOwnerUserId = this.resolveRestoreOwnerUserId(),
  ): string | null {
    const backupOwnerUserId = resolveBackupOwnerUserId(backupData);
    if (!backupOwnerUserId) {
      return '无法验证本地备份所属账号，或备份内的账号标识相互矛盾；已阻止恢复以避免跨账号写入。请使用由单一账号导出的完整备份。';
    }

    if (backupOwnerUserId === currentOwnerUserId) {
      return null;
    }

    return '该本地备份属于其他账号，已阻止恢复以避免把待同步队列、失败记录或冲突副本写入当前账号。请切换到对应账号后再恢复。';
  }


  private buildRestoreSuccessMessage(
    importedCount: number,
    restored: RestoredLocalStateCounts,
  ): string {
    const baseMessage = `恢复成功！已导入 ${importedCount} 个项目`;
    const segments = [
      ...this.buildQueueRestoreSuccessSegments(restored),
      ...this.buildDataSafetyRestoreSuccessSegments(restored),
    ];

    return segments.length === 0 ? baseMessage : `${baseMessage}，${segments.join('，')}`;
  }

  private buildQueueRestoreSuccessSegments(restored: RestoredLocalStateCounts): string[] {
    const segments: string[] = [];
    if (restored.attachmentUploads > 0) {
      segments.push(`已恢复 ${restored.attachmentUploads} 个待上传附件`);
    }
    if (restored.actionQueue > 0) {
      segments.push(`已恢复 ${restored.actionQueue} 个待同步操作`);
    }
    if (restored.retryQueue > 0) {
      segments.push(`已恢复 ${restored.retryQueue} 个待重试同步操作`);
    }
    if (restored.deadLetters > 0) {
      segments.push(`已恢复 ${restored.deadLetters} 条同步失败记录`);
    }
    if (restored.conflicts > 0) {
      segments.push(`已恢复 ${restored.conflicts} 条冲突副本`);
    }
    return segments;
  }

  private buildDataSafetyRestoreSuccessSegments(restored: RestoredLocalStateCounts): string[] {
    const segments: string[] = [];
    if (restored.projectCursors > 0) {
      segments.push(`已恢复 ${restored.projectCursors} 个项目同步游标`);
    }
    if (restored.lastSyncTime > 0) {
      segments.push('已恢复同步时间快照');
    }
    if (restored.replayLog > 0) {
      segments.push(`已恢复 ${restored.replayLog} 条写入审计`);
    }
    if (restored.lastWriteExplain > 0) {
      segments.push('已恢复最近写入解释');
    }
    if (restored.taskTombstones > 0) {
      segments.push(`已恢复 ${restored.taskTombstones} 个任务删除标记`);
    }
    if (restored.connectionTombstones > 0) {
      segments.push(`已恢复 ${restored.connectionTombstones} 个连接删除标记`);
    }
    return segments;
  }

  /**
   * 切换自动备份
   * 开启时自动请求权限（用户点击开关本身就是用户手势）
   */
  async toggleAutoBackup(projectsProvider: () => Project[]): Promise<void> {
    if (this.localBackupService.autoBackupEnabled()) {
      // 关闭自动备份
      this.localBackupService.stopAutoBackup();
    } else {
      // 开启自动备份
      // 先确保已授权（浏览器重启后需要重新请求权限）
      if (!this.localBackupService.isAuthorized()) {
        // 设置项目提供者
        this.localBackupService.setProjectsProvider(projectsProvider);
        // 请求权限（用户点击开关就是用户手势，可以触发权限请求）
        const granted = await this.localBackupService.resumePermission();
        if (!granted) {
          // 权限请求失败或被拒绝，不开启自动备份
          return;
        }
      }

      // 权限已授予，启动自动备份
      this.localBackupService.startAutoBackup(projectsProvider, LOCAL_BACKUP_CONFIG.DEFAULT_INTERVAL_MS);
    }
  }
}

async function readBoundedRetryQueueHoldFile(file: File): Promise<string> {
  if (file.size > RETRY_QUEUE_DUAL_SOURCE_HOLD_BUNDLE_MAX_TEXT_BYTES) {
    throw new RetryQueueDualSourceHoldError('bundle-too-large');
  }
  const bytes = await file.arrayBuffer();
  if (bytes.byteLength > RETRY_QUEUE_DUAL_SOURCE_HOLD_BUNDLE_MAX_TEXT_BYTES) {
    throw new RetryQueueDualSourceHoldError('bundle-too-large');
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new RetryQueueDualSourceHoldError('invalid-bundle');
  }
}

async function captureRestoreFileSnapshot(
  source: File,
): Promise<{ file: File; sourceDigest: string; sourceJson: string }> {
  const bytes = await source.arrayBuffer();
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  const sourceDigest = `sha256:${Array.from(new Uint8Array(digest), byte => (
    byte.toString(16).padStart(2, '0')
  )).join('')}`;
  return {
    file: new File([bytes], source.name, { type: source.type, lastModified: source.lastModified }),
    sourceDigest,
    sourceJson: new TextDecoder().decode(bytes),
  };
}


function formatRestoreError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function readOwnerQueueSnapshot(ownerUserId: string): unknown[] | null {
  if (typeof localStorage === 'undefined') return null;
  const raw = localStorage.getItem(`${LOCAL_QUEUE_CONFIG.QUEUE_STORAGE_KEY}.${ownerUserId}`);
  if (raw === null) return [];
  let parsed: unknown;
  let parseFailed = false;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    parseFailed = true;
  }
  return !parseFailed && Array.isArray(parsed) ? parsed : null;
}

function readOwnerDeadLetterSnapshot(ownerUserId: string): unknown[] | null {
  if (typeof localStorage === 'undefined') return null;
  const raw = localStorage.getItem(`${LOCAL_QUEUE_CONFIG.DEAD_LETTER_STORAGE_KEY}.${ownerUserId}`);
  if (raw === null) return [];
  let parsed: unknown;
  let parseFailed = false;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    parseFailed = true;
  }
  return !parseFailed && Array.isArray(parsed) ? parsed : null;
}

function stableSerialize(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableSerialize).join(',')}]`;
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).sort().map(key => (
      `${JSON.stringify(key)}:${stableSerialize(record[key])}`
    )).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'undefined';
}

function collectRestoreHoldTasks(backup: BackupData): AttachmentRestoreHoldTask[] {
  return (backup.tasks ?? []).map(task => ({
    id: task.id,
    projectId: task.projectId,
    attachments: (task.attachments ?? []).map(attachment => {
      const raw = attachment && typeof attachment === 'object'
        ? attachment as Record<string, unknown>
        : {};
      return {
        id: String(raw['id'] ?? ''),
        type: (raw['type'] ?? 'file') as Attachment['type'],
        name: String(raw['name'] ?? ''),
        url: String(raw['url'] ?? ''),
        ...(typeof raw['storageGeneration'] === 'string'
          ? { storageGeneration: raw['storageGeneration'] }
          : {}),
        ...(typeof raw['deletedAt'] === 'string'
          ? { deletedAt: raw['deletedAt'] }
          : {}),
        ...(typeof raw['thumbnailUrl'] === 'string'
          ? { thumbnailUrl: raw['thumbnailUrl'] }
          : {}),
        createdAt: String(raw['createdAt'] ?? ''),
      };
    }),
  }));
}