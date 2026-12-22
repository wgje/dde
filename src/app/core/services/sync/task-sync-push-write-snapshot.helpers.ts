import type { SupabaseClient } from '@supabase/supabase-js';
import type { Task } from '../../../../models';
import { PermanentFailureError } from '../../../../utils/permanent-failure-error';
import {
  getCompatibleTaskSelectFields,
  getCompatibleTaskWriteRow,
  markTaskCompletedAtColumnUnavailable,
} from '../../../../utils/task-schema-compat';
import { supabaseErrorToError } from '../../../../utils/supabase-error';
import { getUnsafeTaskWriteFields } from '../../../../utils/task-write-payload-integrity';
import type { TaskWriteRow } from './task-sync-operations.types';

export function assertTaskWritePayloadSafe(task: Task, projectId: string): void {
  const unsafeFields = getUnsafeTaskWriteFields(task);
  if (unsafeFields.length === 0) {
    return;
  }

  throw new PermanentFailureError(
    'Task write payload is incomplete; refusing queue or RPC write',
    undefined,
    {
      operation: 'pushTaskPayloadValidation',
      taskId: typeof task?.id === 'string' ? task.id : null,
      projectId,
      unsafeFields,
    },
  );
}

export interface RemoteTaskWriteSnapshot {
  remoteRow: Record<string, unknown> | null;
  expectedRow: Record<string, unknown>;
}

export interface RemoteTaskWriteSnapshotOptions {
  /** Caller cancellation. A mock/legacy builder without abortSignal still gets a fail-closed race. */
  signal?: AbortSignal;
  /** Total timeout for the complete schema-fallback read, including all attempts. */
  timeoutMs?: number;
}

function createSnapshotAbortReason(
  message: string,
  name: 'AbortError' | 'TimeoutError',
): DOMException {
  return new DOMException(message, name);
}

function createAbortRejection(signal: AbortSignal): Promise<never> {
  return new Promise((_, reject) => {
    const rejectWithReason = () => {
      const reason = signal.reason;
      reject(reason instanceof Error ? reason : createSnapshotAbortReason(
        'Remote task write snapshot request was aborted',
        'AbortError',
      ));
    };
    if (signal.aborted) {
      rejectWithReason();
      return;
    }
    signal.addEventListener('abort', rejectWithReason, { once: true });
  });
}

function createSnapshotAbortContext(options: RemoteTaskWriteSnapshotOptions): {
  signal: AbortSignal;
  cleanup: () => void;
} {
  const controller = new AbortController();
  const parentSignal = options.signal;
  const onParentAbort = () => controller.abort(parentSignal?.reason);
  let timeout: ReturnType<typeof setTimeout> | null = null;

  if (parentSignal) {
    if (parentSignal.aborted) {
      controller.abort(parentSignal.reason);
    } else {
      parentSignal.addEventListener('abort', onParentAbort, { once: true });
    }
  }

  if (options.timeoutMs !== undefined) {
    if (!Number.isFinite(options.timeoutMs) || options.timeoutMs < 0) {
      throw new TypeError('Remote task write snapshot timeout must be a non-negative finite number');
    }
    timeout = setTimeout(() => controller.abort(createSnapshotAbortReason(
      `Remote task write snapshot timed out after ${options.timeoutMs}ms`,
      'TimeoutError',
    )), options.timeoutMs);
  }

  return {
    signal: controller.signal,
    cleanup: () => {
      if (timeout !== null) clearTimeout(timeout);
      parentSignal?.removeEventListener('abort', onParentAbort);
    },
  };
}

export async function loadRemoteTaskWriteSnapshot(
  client: SupabaseClient,
  task: Task,
  projectId: string,
  options: RemoteTaskWriteSnapshotOptions = {},
): Promise<RemoteTaskWriteSnapshot> {
  const maxSchemaFallbackAttempts = 3;
  const abortContext = createSnapshotAbortContext(options);
  const abortRejection = createAbortRejection(abortContext.signal);
  let lastError: unknown = null;

  try {
    for (let attempt = 0; attempt < maxSchemaFallbackAttempts; attempt += 1) {
      const expectedRow = getCompatibleTaskWriteRow(
        createTaskWriteRow(task, projectId),
      ) as Record<string, unknown>;
      const selectFields = getCompatibleTaskSelectFields(
        `updated_at,${Object.keys(expectedRow).join(',')}`,
      );
      const query = client
        .from('tasks')
        .select(selectFields)
        .eq('id', task.id)
        .eq('project_id', projectId);
      // Prefer request cancellation at the transport layer. If an older/mock builder
      // does not expose abortSignal, the race below still returns control to the caller.
      const abortableQuery = typeof (query as { abortSignal?: unknown }).abortSignal === 'function'
        ? (query as unknown as {
          abortSignal: (signal: AbortSignal) => typeof query;
        }).abortSignal(abortContext.signal)
        : query;
      const { data, error } = await Promise.race([
        Promise.resolve(abortableQuery.maybeSingle()),
        abortRejection,
      ]);

      if (!error) {
        return {
          remoteRow: data ? data as unknown as Record<string, unknown> : null,
          expectedRow,
        };
      }
      lastError = error;
      if (!markTaskCompletedAtColumnUnavailable(error)) {
        break;
      }
    }

    throw supabaseErrorToError(lastError);
  } finally {
    abortContext.cleanup();
  }
}

export function doesRemoteTaskMatchExpectedWrite(
  remoteRow: Record<string, unknown>,
  expectedRow: Record<string, unknown>,
): boolean {
  return Object.entries(expectedRow).every(([key, expectedValue]) => (
    expectedValue === undefined ||
    stableTaskWriteValue(remoteRow[key]) === stableTaskWriteValue(expectedValue)
  ));
}

function createTaskWriteRow(task: Task, projectId: string): TaskWriteRow {
  return {
    id: task.id,
    project_id: projectId,
    title: task.title,
    content: task.content,
    stage: task.stage,
    parent_id: task.parentId,
    order: task.order,
    rank: task.rank,
    status: task.status,
    x: task.x,
    y: task.y,
    short_id: task.shortId,
    priority: task.priority ?? null,
    due_date: task.dueDate ?? null,
    expected_minutes: task.expected_minutes ?? null,
    cognitive_load: task.cognitive_load ?? null,
    wait_minutes: task.wait_minutes ?? null,
    tags: task.tags ?? [],
    completed_at: task.completedAt ?? null,
    deleted_at: task.deletedAt || null,
    attachments: task.attachments ?? [],
    parking_meta: task.parkingMeta ?? null,
    attention_meta: task.attentionMeta ?? null,
  };
}

function stableTaskWriteValue(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(item => stableTaskWriteValue(item)).join(',')}]`;
  }
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).sort().map(key => (
      `${JSON.stringify(key)}:${stableTaskWriteValue(record[key])}`
    )).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'undefined';
}
