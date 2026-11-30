/** Portable client/worker gate. A deletion is allowed only after an exact, durable retirement receipt. */
export interface AttachmentObjectRetirementIntent {
  ownerUserId: string;
  path: string;
  operationId: string;
}
export type AttachmentObjectRetirementResult =
  | { ok: true }
  | { ok: false; error: string };

type RpcResult = { data: unknown; error: { message?: string } | null };
export interface RetireAttachmentObjectsArgs extends Record<string, unknown> {
  p_owner_id: string;
  p_objects: Array<{ object_path: string; operation_id: string }>;
  p_reason: string;
}
export interface RpcClient {
  rpc?: (name: 'retire_attachment_objects', args: RetireAttachmentObjectsArgs) => PromiseLike<RpcResult>;
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function hasRpcMethod(client: RpcClient): client is RpcClient & {
  rpc: (name: 'retire_attachment_objects', args: RetireAttachmentObjectsArgs) => PromiseLike<RpcResult>;
} {
  return typeof Reflect.get(client, 'rpc') === 'function';
}

function compareRetirementIntentOrder(
  left: AttachmentObjectRetirementIntent & { createdAt?: string; sequence?: number },
  right: AttachmentObjectRetirementIntent & { createdAt?: string; sequence?: number },
): number {
  const leftSequence = typeof left.sequence === 'number' && Number.isSafeInteger(left.sequence)
    ? left.sequence
    : Number.MAX_SAFE_INTEGER;
  const rightSequence = typeof right.sequence === 'number' && Number.isSafeInteger(right.sequence)
    ? right.sequence
    : Number.MAX_SAFE_INTEGER;
  return leftSequence - rightSequence
    || String(left.createdAt ?? '').localeCompare(String(right.createdAt ?? ''))
    || left.path.localeCompare(right.path)
    || left.operationId.localeCompare(right.operationId);
}

/** Do not accept a truthy/unbound RPC result: it must cover every requested path and its durable operation identity. */
export async function retireAttachmentObjectsBeforeDelete(
  client: RpcClient,
  intents: readonly AttachmentObjectRetirementIntent[],
  reason: string,
  isCurrent: () => boolean = () => true,
): Promise<AttachmentObjectRetirementResult> {
  if (intents.length === 0) return { ok: false, error: 'attachment retirement requires durable cleanup intents' };
  const owner = intents[0].ownerUserId;
  const requested = new Set<string>();
  const requestedPaths = new Set<string>();
  const uniqueIntentsByPath = new Map<string, AttachmentObjectRetirementIntent>();
  for (const intent of intents) {
    const parts = intent.path.split('/');
    if (!owner || intent.ownerUserId !== owner || !intent.operationId
      || parts.length !== 4 || parts[0] !== owner || parts.some(part => !part || part.includes('..'))
      || /[\\\x00-\x1f]/.test(intent.path)) {
      return { ok: false, error: 'attachment retirement identity invalid' };
    }
    requestedPaths.add(intent.path);
    const existing = uniqueIntentsByPath.get(intent.path);
    if (!existing || compareRetirementIntentOrder(intent, existing) < 0) {
      uniqueIntentsByPath.set(intent.path, intent);
    }
  }
  const uniqueIntents = [...uniqueIntentsByPath.values()];
  for (const intent of uniqueIntents) requested.add(JSON.stringify([intent.path, intent.operationId]));
  if (!isCurrent()) return { ok: false, error: 'attachment retirement owner context changed' };
  if (!record(client) || !hasRpcMethod(client)) {
    return { ok: false, error: 'attachment retirement RPC unavailable; cleanup intent retained' };
  }
  try {
    const { data, error } = await client.rpc('retire_attachment_objects', {
      p_owner_id: owner,
      p_objects: uniqueIntents.map(intent => ({ object_path: intent.path, operation_id: intent.operationId })),
      p_reason: reason,
    });
    if (!isCurrent()) return { ok: false, error: 'attachment retirement owner context changed' };
    if (error) return { ok: false, error: `attachment retirement failed: ${error.message ?? 'RPC error'}` };
    if (!record(data) || data['status'] !== 'retired' || data['ownerId'] !== owner
      || !Array.isArray(data['objects']) || data['objects'].length !== requested.size) {
      return { ok: false, error: 'attachment retirement rejected or unverified; cleanup intent retained' };
    }
    const seen = new Set<string>();
    for (const row of data['objects']) {
      const rowPath = record(row) && typeof row['path'] === 'string' ? row['path'] : '';
      const rowOperationId = record(row) && typeof row['operationId'] === 'string' ? row['operationId'] : '';
      const key = rowPath ? JSON.stringify([rowPath, rowOperationId]) : '';
      const exactRequested = requested.has(key);
      const durableAlreadyRetired = record(row) && row['status'] === 'already-retired'
        && requestedPaths.has(rowPath) && rowOperationId.length > 0;
      if (!record(row) || !rowPath || !rowOperationId || seen.has(key)
        || (!exactRequested && !durableAlreadyRetired)
        || (row['status'] !== 'retired' && row['status'] !== 'already-retired')) {
        return { ok: false, error: 'attachment retirement receipt identity mismatch; cleanup intent retained' };
      }
      seen.add(key);
    }
    return { ok: true };
  } catch {
    return { ok: false, error: 'attachment retirement result unknown; cleanup intent retained' };
  }
}

