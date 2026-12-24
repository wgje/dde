/**
 * Core Bridge - 核心层桥接
 *
 * 解决 src/services/ 层无法直接引用 src/app/core/ 层的架构限制。
 * 所有 src/services/ 需要使用的 core 层导出，统一从此文件导入。
 *
 * 规则：
 * - 仅放「被 src/services/ 实际依赖」的符号
 * - 不要放仅 app/core 内部使用的符号
 * - 新增导出时请附注使用方
 */

// SimpleSyncService — 被 9 个 services 使用
export { SimpleSyncService } from './app/core/services/simple-sync.service';
export type { ConflictData as SyncConflictData } from './app/core/services/sync/sync-state.service';

// SyncStateService — 被 sync-coordinator 使用以收敛 pendingCount 单一事实源
export { SyncStateService } from './app/core/services/sync/sync-state.service';

// RetryQueueService + RetryableEntityType — 被 sync-coordinator, action-queue 使用
export { RetryQueueService } from './app/core/services/sync/retry-queue.service';
export type { RetryableEntityType } from './app/core/services/sync/retry-queue.service';
export type { RetryQueueItem } from './app/core/services/sync/retry-queue.types';

// Offline snapshot validation — 被 local-reload-checkpoint.helpers 使用（重启前快照校验）
export { validateOfflineSnapshotProjects } from './app/core/services/sync/project-offline-snapshot-validation';

// SessionManagerService — 被 app-lifecycle-orchestrator, event-driven-sync-pulse 使用
export { SessionManagerService } from './app/core/services/sync/session-manager.service';

// ProjectDataService — 被 parking 轻量停泊任务加载、delta-sync-coordinator 使用
export { ProjectDataService } from './app/core/services/sync/project-data.service';
export type {
  ParkedTaskCacheCheckpointOptions,
  ParkedTaskCacheCheckpointResult,
  ParkedTaskCacheSaveOptions,
  ParkedTaskDeltaResult,
  ParkedTaskRemoval,
} from './app/core/services/sync/project-parked-tasks-data.service';

// ProjectSyncCursorService — 被 delta-sync-coordinator 使用（checkForDrift + commitProjectSyncCursor）
export { ProjectSyncCursorService } from './app/core/services/sync/project-sync-cursor.service';

// TaskSyncOperationsService — 被 conflict-resolution 使用（getTombstoneIdsWithStatus）
export { TaskSyncOperationsService } from './app/core/services/sync/task-sync-operations.service';

// ConnectionSyncOperationsService — 被 action-queue-processors 使用（连接 Outbox 回放）
export { ConnectionSyncOperationsService } from './app/core/services/sync/connection-sync-operations.service';

// ProjectSaveFlightCoordinatorService — 被 conflict-resolution 使用（save 单飞项目保存）
export { ProjectSaveFlightCoordinatorService } from './app/core/services/sync/project-save-flight-coordinator.service';
export type { ProjectSaveResult } from './app/core/services/sync/project-save-flight-coordinator.service';

// RealtimePollingService — 被 app-lifecycle-orchestrator, action-queue-processors 使用
export { RealtimePollingService } from './app/core/services/sync/realtime-polling.service';

// SyncResumeCoordinatorService — 被 app-lifecycle-orchestrator 使用（recoverAfterResume 恢复自愈）
export { SyncResumeCoordinatorService } from './app/core/services/sync/sync-resume-coordinator.service';

// RetryQueueEnqueueService — 被 action-queue-processors 使用（hasPendingRetryRecovery + markSyncRecoveredIfIdle）
export { RetryQueueEnqueueService } from './app/core/services/sync/retry-queue-enqueue.service';

// ProjectDeleteCoordinatorService — 被 action-queue-processors 使用（deleteProjectFromCloud）
export { ProjectDeleteCoordinatorService } from './app/core/services/sync/project-delete-coordinator.service';

// UserPreferencesSyncService — 被 action-queue-processors 使用（saveUserPreferences）
export { UserPreferencesSyncService } from './app/core/services/sync/user-preferences-sync.service';

// FocusConsoleSyncService — 被 action-queue-processors 使用（saveFocusSession + upsertRoutineTask + incrementRoutineCompletion）
export { FocusConsoleSyncService } from './app/core/services/sync/focus-console-sync.service';

// TombstoneService — 被 delta-sync-coordinator 使用
export { TombstoneService } from './app/core/services/sync/tombstone.service';

// RetryQueue removal-fence journal pure contract — 被 retry-queue-raw-evidence 使用
export {
  buildMutationFingerprint,
  buildRetryQueueRemovalFenceStorageKey,
  buildStructuredMutationFingerprint,
  createRetryQueueLocalRemovalIdentityDigest,
  getRetryQueueRemovalFenceStorageKeyPrefix,
  inspectRetryQueueValueDescriptors,
  minifyItem,
  parseRetryQueueRemovalFenceStorageEntry,
  RETRY_QUEUE_REMOVAL_FENCE_STORAGE_KEY,
  RETRY_QUEUE_REMOVAL_FENCE_STORAGE_KEY_PREFIX,
} from './app/core/services/sync/retry-queue-fingerprint';
export type { RetryQueuePersistedRemovalFenceRecord } from './app/core/services/sync/retry-queue-fingerprint';

// IndexedDB — 被 indexeddb-health 使用
export { IndexedDBService, DB_CONFIG } from './app/core/state/persistence/indexeddb.service';

// Stores — 被 project-state 使用
export { TaskStore, ProjectStore, ConnectionStore } from './app/core/state/stores';
