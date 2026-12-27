/**
 * 前台再次选择冲突时，“已有耐久决策”只允许恢复原决策。
 *
 * 关键约束（来自生产事故）：
 * - 不能先 load remote：那会重写冲突记录、改变 fingerprint，使旧 handoff 永久失效；
 * - 不能把普通 processQueue 当作恢复：held 动作会被处理循环跳过；
 * - owner/project/handoff 结构不明时必须 fail-closed，保留证据而不是重算。
 */
import type { QueuedAction } from './action-queue.types';
import {
  areProjectConflictDigestsEquivalent,
  type ConflictRecord,
  type ProjectConflictLocalHandoffMutationResult,
  type VerifyProjectConflictLocalHandoffInput,
} from './conflict-storage.helpers';
import type { ProjectSessionContext } from './project-operation-conflict.types';
import { doesActiveConflictMatchSnapshot } from './project-operation-conflict-fingerprint';

export type ResumeStoredConflictHandoffOutcome =
  | { status: 'recovery-requested' }
  | { status: 'already-complete'; cleared: boolean }
  | { status: 'replacement-pending' }
  | { status: 'owner-mismatch' }
  | { status: 'invalid-handoff' }
  | { status: 'action-missing' }
  | { status: 'recovery-unavailable' }
  | { status: 'storage-paused' }
  | { status: 'awaiting-storage-load' }
  | { status: 'stale-session' };

export interface ResumeStoredConflictHandoffDeps {
  isSessionCurrent: () => boolean;
  getRemainingConflict: (projectId: string) => Promise<ConflictRecord | null>;
  getQueueStorageLoadState: () => string | undefined;
  getPendingActionsForProject: ((projectId: string) => QueuedAction[]) | undefined;
  requestRecovery: (() => boolean) | undefined;
  clearCompleted: (input: VerifyProjectConflictLocalHandoffInput) => Promise<ProjectConflictLocalHandoffMutationResult>;
  getActiveConflict: () => Parameters<typeof doesActiveConflictMatchSnapshot>[0];
  clearActiveConflict: () => void;
}

export async function resumeStoredConflictHandoff(
  input: { projectId: string; storedConflict: ConflictRecord; sessionContext: ProjectSessionContext },
  deps: ResumeStoredConflictHandoffDeps,
): Promise<ResumeStoredConflictHandoffOutcome> {
  const { projectId, storedConflict, sessionContext } = input;
  if (!deps.isSessionCurrent()) return { status: 'stale-session' };
  const handoff = storedConflict.localHandoff;
  const owner = sessionContext.ownerUserId;
  if (!handoff || !owner || handoff.ownerUserId !== owner || handoff.projectId !== projectId) {
    return { status: 'owner-mismatch' };
  }
  if (!isResumableConflictHandoff(handoff)) return { status: 'invalid-handoff' };

  // 读取状态未知时按“已加载”处理（保持既有行为）；明确未加载时必须等
  // ActionQueue 的 owner-storage 事件触发恢复，不能提前承诺“正在恢复”。
  const storageState = deps.getQueueStorageLoadState?.();
  if (storageState !== undefined && storageState !== 'loaded') {
    // 未加载时也要先挂上恢复入口；owner-storage 加载完成事件会再次触发它。
    return deps.requestRecovery?.()
      ? { status: 'awaiting-storage-load' } : { status: 'recovery-unavailable' };
  }
  const projectActions = deps.getPendingActionsForProject
    ? deps.getPendingActionsForProject(projectId) : null;
  if (projectActions && !projectActions.some(action => isHandoffAction(action, handoff))) {
    if (handoff.state === 'complete' && handoff.reservationId) {
      const cleared = await clearCompletedHandoff(storedConflict, owner, deps);
      if (cleared === 'replacement-pending') return { status: 'replacement-pending' };
      return { status: 'already-complete', cleared };
    }
    return { status: 'action-missing' };
  }

  if (deps.requestRecovery?.()) return { status: 'recovery-requested' };
  return { status: 'recovery-unavailable' };
}

function isHandoffAction(
  action: QueuedAction,
  handoff: NonNullable<ConflictRecord['localHandoff']>,
): boolean {
  return action.localHandoff?.kind === 'resolved-project-conflict'
    && action.localHandoff.actionId === handoff.actionId
    && action.localHandoff.operationId === handoff.operationId;
}

function isResumableConflictHandoff(handoff: NonNullable<ConflictRecord['localHandoff']>): boolean {
  return handoff.kind === 'resolved-project-conflict'
    && (handoff.state === 'required' || handoff.state === 'reserved'
      || handoff.state === 'effects-applied' || handoff.state === 'complete')
    && typeof handoff.actionId === 'string' && handoff.actionId.length > 0
    && typeof handoff.operationId === 'string' && handoff.operationId.length > 0
    && typeof handoff.payloadDigest === 'string' && handoff.payloadDigest.length > 0
    && typeof handoff.conflictFingerprint === 'string' && handoff.conflictFingerprint.length > 0
    // required 尚未预留；reserved/effects-applied/complete 必须带预留凭据，否则状态机无法判定身份。
    && (handoff.state === 'required'
      ? handoff.reservationId === undefined
      : typeof handoff.reservationId === 'string' && handoff.reservationId.length > 0);
}

async function clearCompletedHandoff(
  storedConflict: ConflictRecord,
  ownerUserId: string,
  deps: ResumeStoredConflictHandoffDeps,
): Promise<boolean | 'replacement-pending'> {
  const handoff = storedConflict.localHandoff!;
  const result = await deps.clearCompleted({
    ownerUserId,
    projectId: storedConflict.projectId,
    actionId: handoff.actionId,
    operationId: handoff.operationId,
    payloadDigest: handoff.payloadDigest,
    conflictFingerprint: handoff.conflictFingerprint,
    reservationId: handoff.reservationId!,
  }).catch(() => ({ status: 'storage-failed' as const }));
  if (result.status !== 'committed' || !deps.isSessionCurrent()) return false;
  const remaining = await deps.getRemainingConflict(storedConflict.projectId).catch(() => undefined);
  if (!deps.isSessionCurrent() || remaining === undefined) return false;
  // 决策本身已收口；若晚到证据让记录继续存在，它是“新冲突”而不是清理失败。
  if (remaining) return 'replacement-pending';
  if (doesActiveConflictMatchSnapshot(deps.getActiveConflict(), {
    projectId: storedConflict.projectId,
    conflictedAt: storedConflict.conflictedAt,
    local: storedConflict.localProject,
    remote: storedConflict.remoteProject,
    pendingTaskDeleteIds: storedConflict.pendingTaskDeleteIds,
    pendingTaskDeleteBaseUpdatedAtMap: storedConflict.pendingTaskDeleteBaseUpdatedAtMap,
    operationConflicts: storedConflict.operationConflicts,
  })) deps.clearActiveConflict();
  return true;
}

export interface StoredConflictHandoffResumeDeps {
  isSessionCurrent: (context: ProjectSessionContext) => boolean;
  getRemainingConflict: ResumeStoredConflictHandoffDeps['getRemainingConflict'];
  getRetiredConflict?: (projectId: string) => Promise<ConflictRecord | null>;
  getActionQueue: () => {
    queueFrozen?: () => boolean;
    retryFrozenStorage?: () => Promise<boolean>;
    getCurrentOwnerStorageLoadState?: () => string;
    getPendingActionsForProject?: (projectId: string) => QueuedAction[];
    requestProjectConflictHandoffRecovery?: () => boolean;
    requestProjectConflictHandoffRecoveryAndWait?: () => Promise<boolean>;
  };
  clearCompleted: (input: VerifyProjectConflictLocalHandoffInput) => Promise<ProjectConflictLocalHandoffMutationResult>;
  getActiveConflict: ResumeStoredConflictHandoffDeps['getActiveConflict'];
  clearActiveConflict: () => void;
  toast: { info: (title: string, message: string) => void; warning: (title: string, message: string) => void };
  logger: {
    error: (message: string, context: Record<string, unknown>) => void;
    warn: (message: string, context: Record<string, unknown>) => void;
  };
}

/** 前台入口：恢复既有耐久决策，并向前台如实报告结果。 */
export function createStoredConflictHandoffResume(deps: StoredConflictHandoffResumeDeps) {
  return async (
    projectId: string,
    storedConflict: ConflictRecord,
    sessionContext: ProjectSessionContext,
  ): Promise<boolean> => {
    const queue = deps.getActionQueue();
    if (!deps.isSessionCurrent(sessionContext)) return false;
    if (queue.queueFrozen?.()) {
      try { await queue.retryFrozenStorage?.(); } catch { /* 保留既有决策与队列，下面报告真实暂停状态。 */ }
      if (!deps.isSessionCurrent(sessionContext)) return false;
      if (queue.queueFrozen()) {
        reportStoredConflictHandoffOutcome(projectId, storedConflict, { status: 'storage-paused' }, deps);
        return false;
      }
    }
    const requestRecovery = queue.requestProjectConflictHandoffRecovery;
    const requestAndWait = queue.requestProjectConflictHandoffRecoveryAndWait;
    let flight: Promise<boolean> | undefined;
    const request = typeof requestAndWait === 'function' ? () => {
      flight = requestAndWait.call(queue);
      return true;
    } : typeof requestRecovery === 'function' ? () => requestRecovery.call(queue) : undefined;
    const outcome = await resumeStoredConflictHandoff({ projectId, storedConflict, sessionContext }, {
      isSessionCurrent: () => deps.isSessionCurrent(sessionContext),
      getRemainingConflict: deps.getRemainingConflict,
      getQueueStorageLoadState: () => queue.getCurrentOwnerStorageLoadState?.(),
      getPendingActionsForProject: queue.getPendingActionsForProject?.bind(queue),
      requestRecovery: request,
      clearCompleted: deps.clearCompleted,
      getActiveConflict: deps.getActiveConflict,
      clearActiveConflict: deps.clearActiveConflict,
    });
    if (flight) {
      try { await flight; } catch { /* Readback, never request acceptance, decides completion. */ }
      if (!deps.isSessionCurrent(sessionContext)) return false;
      const remaining = await deps.getRemainingConflict(projectId).catch(() => undefined);
      if (!deps.isSessionCurrent(sessionContext)) return false;
      const receipt = remaining === null && deps.getRetiredConflict
        ? await deps.getRetiredConflict(projectId).catch(() => null) : null;
      const handoff = storedConflict.localHandoff;
      const retired = receipt?.acknowledged && !receipt.localHandoff && handoff
        && receipt.retiredLocalHandoffs?.some(item =>
          item.ownerUserId === handoff.ownerUserId && item.projectId === handoff.projectId
          && item.actionId === handoff.actionId && item.operationId === handoff.operationId
          && areProjectConflictDigestsEquivalent(item.payloadDigest, handoff.payloadDigest)
          && areProjectConflictDigestsEquivalent(item.conflictFingerprint, handoff.conflictFingerprint)
          && (handoff.state === 'required' || item.reservationId === handoff.reservationId));
      if (retired && deps.isSessionCurrent(sessionContext)) {
        if (doesActiveConflictMatchSnapshot(deps.getActiveConflict(), {
          projectId, conflictedAt: storedConflict.conflictedAt,
          local: storedConflict.localProject, remote: storedConflict.remoteProject,
          pendingTaskDeleteIds: storedConflict.pendingTaskDeleteIds,
          pendingTaskDeleteBaseUpdatedAtMap: storedConflict.pendingTaskDeleteBaseUpdatedAtMap,
          operationConflicts: storedConflict.operationConflicts,
        })) deps.clearActiveConflict();
        return true;
      }
    }
    reportStoredConflictHandoffOutcome(projectId, storedConflict, outcome, deps);
    return outcome.status === 'already-complete' && outcome.cleared;
  };
}

function reportStoredConflictHandoffOutcome(
  projectId: string,
  storedConflict: ConflictRecord,
  outcome: ResumeStoredConflictHandoffOutcome,
  deps: Pick<StoredConflictHandoffResumeDeps, 'toast' | 'logger'>,
): void {
  const handoff = storedConflict.localHandoff;
  const context = {
    projectId, actionId: handoff?.actionId,
    operationId: handoff?.operationId, state: handoff?.state,
  };
  switch (outcome.status) {
    case 'stale-session':
      return;
    case 'storage-paused':
      deps.toast.warning('存储待恢复', '既有冲突决策已保留；本地队列仍暂停，尚未开始同步。请先导出安全包，不要清除站点数据。');
      return;
    case 'recovery-requested':
      deps.toast.info('已请求恢复原决策', '将继续已有冲突决策，本次新选择未提交；是否完成以队列和冲突状态为准。');
      return;
    case 'replacement-pending':
      deps.toast.info('原决策已完成', '稍后到达的新冲突已保留，请检查新的冲突材料');
      return;
    case 'already-complete':
      if (outcome.cleared) deps.toast.info('冲突已收口', '已完成同步的冲突记录已清理');
      else deps.toast.warning('冲突记录待清理', '冲突已同步完成，但清理记录失败，请稍后重试，无需清理存储');
      return;
    case 'owner-mismatch':
    case 'invalid-handoff':
      deps.toast.warning('冲突状态不明', '无法确认已有冲突决策的归属，请稍后重试');
      return;
    case 'action-missing':
      deps.logger.error('既有冲突决策找不到待重放动作', context);
      deps.toast.warning('冲突决策待恢复', '冲突决策已保留，但待重放动作不在当前队列中，请勿清理存储并导出诊断');
      return;
    case 'awaiting-storage-load':
      deps.toast.info('冲突决策待恢复', '本地队列尚未加载完成，加载后会自动恢复既有决策，本次新选择未提交');
      return;
    case 'recovery-unavailable':
      deps.logger.warn('既有冲突决策恢复入口未注册', context);
      deps.toast.warning('冲突决策待恢复', '已有冲突解决决策尚未启动恢复，请稍后重试，无需清理存储');
      return;
  }
}
