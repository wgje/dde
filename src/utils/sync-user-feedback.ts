export type SyncUserFeedbackTone = 'retry' | 'manual-review' | 'auth' | 'conflict' | 'storage' | 'neutral';

export interface SyncFailureUserFeedback {
  summary: string;
  nextStep: string;
  tone: SyncUserFeedbackTone;
}

export interface SyncActionIdentityInput {
  type?: string | null;
  entityType?: string | null;
}

export interface SyncFailureUserFeedbackInput {
  action?: SyncActionIdentityInput | null;
  reason?: string | null;
  lastError?: string | null;
  retryCount?: number | null;
}

export interface QueueItemUserFeedback {
  label: string;
  detail: string;
}

export interface PendingActionUserFeedbackInput {
  type?: string | null;
  entityType?: string | null;
  syncState?: string | null;
  reason?: string | null;
  lastError?: string | null;
  retryCount?: number | null;
}

export interface RetryQueueUserFeedbackInput {
  type?: string | null;
  operation?: string | null;
  retryCount?: number | null;
  lastFailure?: { message?: string | null } | null;
}

const ACTION_LABELS: Record<string, string> = {
  create: '创建',
  update: '更新',
  upsert: '更新',
  delete: '删除',
  remove: '删除',
};

const ENTITY_LABELS: Record<string, string> = {
  project: '项目',
  task: '任务',
  connection: '关联',
  attachment: '附件',
  preference: '设置',
  'focus-session': '专注会话',
  'routine-task': '日常任务',
  'routine-completion': '日常完成记录',
};

const SYNC_STATE_LABELS: Record<string, string> = {
  local_committed: '已在本地保存',
  held: '等待核对',
  pending_sync: '等待同步',
  syncing: '正在同步',
  retry_scheduled: '已安排重试',
  conflict_detected: '需要核对版本',
  conflict_saved: '冲突证据已保存',
  dead_letter: '操作失败，记录已保留',
  blocked_by_auth: '等待登录',
  blocked_by_protocol: '需要核对同步协议',
  storage_frozen: '本地存储待确认',
};

/** Maps raw queue diagnostics to customer-safe copy without rewriting stored evidence. */
export function buildSyncFailureUserFeedback(
  input: SyncFailureUserFeedbackInput,
): SyncFailureUserFeedback {
  const diagnostics = joinDiagnostics(input);
  return buildFeedbackForKind(
    classifyFailure(diagnostics),
    resolveActionLabel(input.action ?? null),
    hasRetryLimit(diagnostics),
    input.action != null,
  );
}

type SyncFailureKind = 'conflict' | 'auth' | 'storage' | 'write' | 'network' | 'unknown';

function buildFeedbackForKind(
  kind: SyncFailureKind,
  actionLabel: string,
  retryLimitReached: boolean,
  hasAction: boolean,
): SyncFailureUserFeedback {
  switch (kind) {
    case 'conflict':
      return {
        summary: `${actionLabel}未完成，操作身份或内容与当前记录不一致，原操作已保留。`,
        nextStep: '请先核对双方证据，再选择保留版本或继续原操作。',
        tone: 'conflict',
      };
    case 'auth':
      return {
        summary: `${actionLabel}尚未同步，操作已保留在本地。`,
        nextStep: '请完成登录或等待账号状态就绪后重试。',
        tone: 'auth',
      };
    case 'storage':
      return {
        summary: `${actionLabel}的本地队列保存未获确认，原始操作仍保留。`,
        nextStep: '请重新读取队列；若仍未确认，请导出恢复包后处理。',
        tone: 'storage',
      };
    case 'write':
      return buildWriteFailureFeedback(actionLabel, retryLimitReached);
    case 'network':
      return {
        summary: `${actionLabel}同步未完成，原始操作仍保留。`,
        nextStep: '网络恢复后重试；若持续失败，展开“技术详情”并导出恢复包。',
        tone: 'retry',
      };
    default:
      return buildUnknownFailureFeedback(actionLabel, retryLimitReached, hasAction);
  }
}

function buildWriteFailureFeedback(
  actionLabel: string,
  retryLimitReached: boolean,
): SyncFailureUserFeedback {
  return retryLimitReached
    ? {
        summary: `${actionLabel}未完成，原始操作和数据仍保留在本地。`,
        nextStep: '请展开“技术详情”核对原因；导出恢复包后，再手动重试或忽略。',
        tone: 'manual-review',
      }
    : {
        summary: `${actionLabel}未完成，原操作仍保留。`,
        nextStep: '请先确认云端状态，再点“重试”；若仍失败，请导出恢复包后处理。',
        tone: 'retry',
      };
}

function buildUnknownFailureFeedback(
  actionLabel: string,
  retryLimitReached: boolean,
  hasAction: boolean,
): SyncFailureUserFeedback {
  if (retryLimitReached || hasAction) {
    return {
      summary: `${actionLabel}未完成，原始操作和数据仍保留在本地。`,
      nextStep: retryLimitReached
        ? '请展开“技术详情”核对原因；导出恢复包后，再手动重试或忽略。'
        : '请展开“技术详情”核对原因；必要时导出恢复包后再重试。',
      tone: 'manual-review',
    };
  }
  return {
    summary: '操作未完成，原始记录与失败证据仍保留。',
    nextStep: '请展开“技术详情”核对原因；必要时导出恢复包后再重试。',
    tone: 'neutral',
  };
}

function joinDiagnostics(input: SyncFailureUserFeedbackInput): string {
  return [input.lastError, input.reason]
    .filter((value): value is string => typeof value === 'string' && value.trim().length > 0)
    .join(' | ');
}

function classifyFailure(diagnostics: string): SyncFailureKind {
  if (isReplayIdentityConflict(diagnostics)) return 'conflict';
  if (isAuthPending(diagnostics)) return 'auth';
  if (isStorageFailure(diagnostics)) return 'storage';
  if (isTaskOrProjectWriteFailure(diagnostics)) return 'write';
  if (isNetworkFailure(diagnostics)) return 'network';
  return 'unknown';
}

function hasRetryLimit(diagnostics: string): boolean {
  return /超过最大重试次数|max[\s_-]*retries|retry-limit/i.test(diagnostics);
}

export function buildPendingActionUserFeedback(
  input: PendingActionUserFeedbackInput,
): QueueItemUserFeedback {
  const label = buildQueueRowLabel(input.entityType, input.type);
  const state = input.syncState
    ? SYNC_STATE_LABELS[input.syncState] ?? '同步状态待确认'
    : '等待同步';
  const failure = hasDiagnostics(input)
    ? buildSyncFailureUserFeedback({
        action: { type: input.type, entityType: input.entityType },
        reason: input.reason,
        lastError: input.lastError,
        retryCount: input.retryCount,
      })
    : null;
  return {
    label,
    detail: [state, failure?.summary].filter(Boolean).join(' · '),
  };
}

export function buildRetryQueueUserFeedback(
  input: RetryQueueUserFeedbackInput,
): QueueItemUserFeedback {
  const retryCount = typeof input.retryCount === 'number' && Number.isFinite(input.retryCount)
    ? Math.max(0, Math.trunc(input.retryCount))
    : 0;
  const label = buildQueueRowLabel(input.type, input.operation);
  const message = input.lastFailure?.message;
  const failure = typeof message === 'string' && message.trim().length > 0
    ? buildSyncFailureUserFeedback({
        action: { type: input.operation ?? undefined, entityType: input.type ?? undefined },
        reason: message,
        retryCount,
      })
    : null;
  return {
    label,
    detail: [
      `重试 ${retryCount} 次`,
      failure ? failure.nextStep : '等待重试',
    ].join(' · '),
  };
}

function buildQueueRowLabel(entityType?: string | null, operation?: string | null): string {
  const entity = entityType ? ENTITY_LABELS[entityType] ?? '操作' : '操作';
  const action = operation ? ACTION_LABELS[operation] ?? '待处理' : '待处理';
  return `${entity} · ${action}`;
}

function hasDiagnostics(input: SyncFailureUserFeedbackInput): boolean {
  return [input.reason, input.lastError].some(
    value => typeof value === 'string' && value.trim().length > 0,
  );
}

function resolveActionLabel(
  action: SyncActionIdentityInput | null,
): string {
  if (!action) return '操作';
  const verb = action.type ? ACTION_LABELS[action.type] ?? '操作' : '操作';
  const entity = action.entityType ? ENTITY_LABELS[action.entityType] ?? '' : '';
  return `${verb}${entity}`;
}

function isReplayIdentityConflict(value: string): boolean {
  return /SYNC_TASK_REPLAY_IDENTITY_CONFLICT|operation_id_payload_mismatch|REPLAY_IDENTITY_CONFLICT|remote-newer|remote-tombstone|identity-conflict|云端已有更新|云端记录已有更新/i.test(value);
}

function isAuthPending(value: string): boolean {
  return /SYNC_AUTH_PENDING|认证状态尚未就绪|等待账号|登录后继续/i.test(value);
}

function isStorageFailure(value: string): boolean {
  return /quota_exceeded|corrupt_local_queue_snapshot|storage_failure|backup_failed|本地队列保存|队列暂缓写入|保存未获确认|存储空间不足/i.test(value);
}

function isTaskOrProjectWriteFailure(value: string): boolean {
  return /SYNC_TASK_WRITE_FAILED|SYNC_PROJECT_WRITE_FAILED|task:(?:create|update|delete)\s*未完成|project:(?:create|update)\s*未完成|未发现\s*RetryQueue\s*接管项/i.test(value);
}

function isNetworkFailure(value: string): boolean {
  return /NetworkError|Failed to fetch|网络错误|网络连接|浏览器恢复连接中|offline/i.test(value);
}
