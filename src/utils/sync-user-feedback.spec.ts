import { describe, expect, it } from 'vitest';
import {
  buildPendingActionUserFeedback,
  buildRetryQueueUserFeedback,
  buildSyncFailureUserFeedback,
} from './sync-user-feedback';

const DELETE_FAILURE_REASON =
  '超过最大重试次数 (5): SYNC_TASK_WRITE_FAILED | task:delete 未完成，且未发现 RetryQueue 接管项';

describe('sync user feedback', () => {
  it('turns the recorded task-delete technical failure into a safe summary and next step', () => {
    const feedback = buildSyncFailureUserFeedback({
      action: { type: 'delete', entityType: 'task' },
      reason: DELETE_FAILURE_REASON,
      lastError: 'SYNC_TASK_WRITE_FAILED | task:delete 未完成，且未发现 RetryQueue 接管项',
      retryCount: 5,
    });

    expect(feedback).toMatchObject({
      summary: '删除任务未完成，原始操作和数据仍保留在本地。',
      tone: 'manual-review',
    });
    expect(feedback.nextStep).toBe('请重试，或导出恢复包后处理。');
    expect(feedback.nextStep).not.toContain('技术详情');
    expect(`${feedback.summary} ${feedback.nextStep}`).not.toContain('SYNC_TASK_WRITE_FAILED');
    expect(`${feedback.summary} ${feedback.nextStep}`).not.toContain('task:delete');
  });

  it('keeps an ordinary task failure retryable without exposing the raw code', () => {
    const feedback = buildSyncFailureUserFeedback({
      action: { type: 'update', entityType: 'task' },
      reason: 'SYNC_TASK_WRITE_FAILED | task:update 未完成，且未发现 RetryQueue 接管项',
      retryCount: 1,
    });

    expect(feedback.summary).toBe('更新任务未完成，原操作仍保留。');
    expect(feedback.nextStep).toBe('请重试；仍失败时可导出恢复包。');
    expect(feedback.tone).toBe('retry');
  });

  it('maps auth delay, replay identity conflict and network failures to distinct next steps', () => {
    const auth = buildSyncFailureUserFeedback({
      action: { type: 'create', entityType: 'task' },
      reason: 'SYNC_AUTH_PENDING | 认证状态尚未就绪，请稍后重试',
      retryCount: 0,
    });
    const conflict = buildSyncFailureUserFeedback({
      action: { type: 'update', entityType: 'task' },
      reason: 'operation_id_payload_mismatch',
      lastError: 'SYNC_TASK_REPLAY_IDENTITY_CONFLICT | 任务回放身份冲突，已保留原操作并隔离',
      retryCount: 1,
    });
    const network = buildSyncFailureUserFeedback({
      action: { type: 'create', entityType: 'preference' },
      reason: 'NetworkError: Failed to fetch',
      retryCount: 2,
    });

    expect(auth.nextStep).toBe('请登录后重试。');
    expect(auth.tone).toBe('auth');
    expect(conflict.summary).toContain('身份或内容');
    expect(conflict.nextStep).toBe('请选择保留版本或继续原操作。');
    expect(conflict.tone).toBe('conflict');
    expect(network.nextStep).toBe('网络恢复后重试。');
    expect(network.tone).toBe('retry');
  });

  it('formats pending action and RetryQueue rows without exposing ids or raw diagnostics', () => {
    const pending = buildPendingActionUserFeedback({
      type: 'delete',
      entityType: 'task',
      syncState: 'retry_scheduled',
      lastError: 'SYNC_TASK_WRITE_FAILED | task:delete 未完成，且未发现 RetryQueue 接管项',
    });
    const retry = buildRetryQueueUserFeedback({
      type: 'task',
      operation: 'upsert',
      retryCount: 2,
      lastFailure: { message: 'NetworkError: Failed to fetch' },
    });

    expect(pending.label).toBe('任务 · 删除');
    expect(pending.detail).toContain('已安排重试');
    expect(pending.detail).toContain('删除任务未完成');
    expect(pending.detail).not.toContain('SYNC_TASK_WRITE_FAILED');
    expect(pending.detail).not.toContain('task:delete');

    expect(retry.label).toBe('任务 · 更新');
    expect(retry.detail).toContain('重试 2 次');
    expect(retry.detail).toContain('网络恢复后重试');
    expect(retry.detail).not.toContain('NetworkError');
  });

  it('never echoes unknown entity or operation identifiers into visible queue copy', () => {
    const unknownEntity = 'internal-entity-4f0c8bc9';
    const unknownOperation = 'internal-operation-a2e7d61b';
    const technicalReason = `SYNC_TASK_WRITE_FAILED | ${unknownOperation} | ${unknownEntity}`;

    const pending = buildPendingActionUserFeedback({
      type: unknownOperation,
      entityType: unknownEntity,
      syncState: 'future-state',
      lastError: technicalReason,
    });
    const retry = buildRetryQueueUserFeedback({
      type: unknownEntity,
      operation: unknownOperation,
      retryCount: 1,
      lastFailure: { message: technicalReason },
    });
    const failure = buildSyncFailureUserFeedback({
      action: { type: unknownOperation, entityType: unknownEntity },
      reason: technicalReason,
      retryCount: 1,
    });

    expect(pending.label).toBe('操作 · 待处理');
    expect(retry.label).toBe('操作 · 待处理');
    for (const visible of [
      pending.label,
      pending.detail,
      retry.label,
      retry.detail,
      failure.summary,
      failure.nextStep,
    ]) {
      expect(visible).not.toContain(unknownEntity);
      expect(visible).not.toContain(unknownOperation);
    }
  });

  it('keeps all next steps to concise user actions without technical analysis guidance', () => {
    const nextSteps = [
      buildSyncFailureUserFeedback({
        action: { type: 'delete', entityType: 'task' },
        reason: DELETE_FAILURE_REASON,
        retryCount: 5,
      }).nextStep,
      buildSyncFailureUserFeedback({
        action: { type: 'update', entityType: 'task' },
        reason: 'SYNC_TASK_WRITE_FAILED | task:update 未完成',
        retryCount: 1,
      }).nextStep,
      buildSyncFailureUserFeedback({
        action: { type: 'update', entityType: 'task' },
        reason: 'SYNC_TASK_REPLAY_IDENTITY_CONFLICT',
      }).nextStep,
      buildSyncFailureUserFeedback({
        action: { type: 'create', entityType: 'task' },
        reason: 'SYNC_AUTH_PENDING',
      }).nextStep,
      buildSyncFailureUserFeedback({
        action: { type: 'create', entityType: 'task' },
        reason: 'storage backup_failed',
      }).nextStep,
      buildSyncFailureUserFeedback({
        action: { type: 'create', entityType: 'task' },
        reason: 'NetworkError: Failed to fetch',
      }).nextStep,
      buildSyncFailureUserFeedback({ reason: 'unknown technical detail' }).nextStep,
    ];
    for (const nextStep of nextSteps) {
      expect(nextStep).not.toMatch(/技术详情|错误码|核对原因|核对双方证据|手动|分析原因/);
    }
  });

  it('fails safe for unknown diagnostics and never promotes identifiers into user copy', () => {
    const operationId = '123e4567-e89b-12d3-a456-426614174000';
    const feedback = buildSyncFailureUserFeedback({
      action: { type: 'delete', entityType: 'task' },
      reason: `unexpected technical detail ${operationId}`,
      lastError: operationId,
      retryCount: 1,
    });

    expect(feedback.summary).toBe('删除任务未完成，原始操作和数据仍保留在本地。');
    expect(feedback.nextStep).toBe('请重试，必要时导出恢复包。');
    expect(feedback.nextStep).not.toContain('技术详情');
    expect(`${feedback.summary} ${feedback.nextStep}`).not.toContain(operationId);
  });
});
