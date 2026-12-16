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

export async function loadRemoteTaskWriteSnapshot(
  client: SupabaseClient,
  task: Task,
  projectId: string,
): Promise<RemoteTaskWriteSnapshot> {
  const maxSchemaFallbackAttempts = 3;
  let lastError: unknown = null;

  for (let attempt = 0; attempt < maxSchemaFallbackAttempts; attempt += 1) {
    const expectedRow = getCompatibleTaskWriteRow(
      createTaskWriteRow(task, projectId),
    ) as Record<string, unknown>;
    const selectFields = getCompatibleTaskSelectFields(
      `updated_at,${Object.keys(expectedRow).join(',')}`,
    );
    const { data, error } = await client
      .from('tasks')
      .select(selectFields)
      .eq('id', task.id)
      .eq('project_id', projectId)
      .maybeSingle();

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
