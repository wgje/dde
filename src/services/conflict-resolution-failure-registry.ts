/**
 * 结构化合并失败的内存注册表（volatile，仅 UI 传输用）。
 *
 * 从 ProjectOperationConflictService 下切：无 Angular、无 IO，依赖 owner/fence/
 * session 读取回调与全量指纹函数，便于直接单测。绝不写入 ConflictRecord。
 */
import type { ConflictRecord } from './conflict-storage.helpers';
import type { ConflictResolutionFailureView } from './project-operation-conflict.types';
import { createConflictRecordFullFingerprint } from './conflict-evidence-export';

export interface ConflictResolutionFailureRegistryDeps {
  currentOwnerUserId: () => string;
  sessionGeneration: () => number;
  authFence: () => string;
}

export interface ConflictFailureInput {
  projectId: string;
  action: 'merge' | 'plan' | 'local' | 'remote';
  code?: ConflictResolutionFailureView['code'];
  failureKind?: ConflictResolutionFailureView['failureKind'];
  actions?: ConflictResolutionFailureView['actions'];
  taskIds?: string[];
  ownerUserId: string;
  sessionGeneration: number;
  authFence: string | undefined;
  conflictRecord: ConflictRecord;
  message: string;
  issues: Array<Record<string, unknown>>;
  createdAt: string;
}

export class ConflictResolutionFailureRegistry {
  private readonly failures = new Map<string, ConflictResolutionFailureView>();

  constructor(private readonly deps: ConflictResolutionFailureRegistryDeps) {}

  private key(projectId: string, ownerUserId: string): string {
    return `${ownerUserId}::${projectId}`;
  }

  record(input: ConflictFailureInput): void {
    this.failures.set(this.key(input.projectId, input.ownerUserId), {
      schemaVersion: 1,
      code: input.code ?? 'CONNECTION_MERGE_BLOCKED',
      failureKind: input.failureKind ?? 'strict-connection-merge-blocked',
      projectId: input.projectId,
      action: input.action,
      ownerUserId: input.ownerUserId,
      sessionGeneration: input.sessionGeneration,
      authFence: input.authFence,
      conflictFullFingerprint: createConflictRecordFullFingerprint(input.conflictRecord),
      createdAt: input.createdAt,
      message: input.message,
      issues: input.issues,
      taskIds: input.taskIds,
      originalEvidenceRetained: true,
      actions: input.actions ?? ['retry-remote', 'use-local', 'use-remote', 'export-conflict-evidence'],
    });
  }

  /** 清空某 project（不指定 owner 时清所有 owner），新决策开始/成功后调用。 */
  clear(projectId: string, ownerUserId?: string | null): void {
    if (ownerUserId !== undefined) {
      this.failures.delete(this.key(projectId, ownerUserId ?? this.deps.currentOwnerUserId()));
      return;
    }
    for (const key of [...this.failures.keys()]) {
      if (key.endsWith(`::${projectId}`)) this.failures.delete(key);
    }
  }

  /**
   * 读取当前 owner 的失败；owner/fence/session 任一漂移即删除并返回 null。
   * 同 projectId 的新账号绝不继承旧账号的失败。
   */
  read(projectId: string): ConflictResolutionFailureView | null {
    const ownerUserId = this.deps.currentOwnerUserId();
    const key = this.key(projectId, ownerUserId);
    const failure = this.failures.get(key);
    if (!failure) return null;
    const fence = this.deps.authFence();
    if (failure.ownerUserId !== ownerUserId
      || failure.sessionGeneration !== this.deps.sessionGeneration()
      || (failure.authFence !== undefined && failure.authFence !== fence)) {
      this.failures.delete(key);
      return null;
    }
    return failure;
  }

  /** 存储记录推进/被替换后，全量指纹不一致即视为过期。 */
  matchesStoredConflict(failure: ConflictResolutionFailureView, storedConflict: ConflictRecord | null): boolean {
    if (!storedConflict || storedConflict.projectId !== failure.projectId) return false;
    if ((storedConflict.ownerUserId ?? this.deps.currentOwnerUserId()) !== failure.ownerUserId) return false;
    try {
      return createConflictRecordFullFingerprint(storedConflict) === failure.conflictFullFingerprint;
    } catch {
      return false;
    }
  }
}
