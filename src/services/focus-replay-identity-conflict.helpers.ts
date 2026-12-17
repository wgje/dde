export const FOCUS_REPLAY_IDENTITY_CONFLICT_RPC_REASON = 'operation_id_payload_mismatch';
export const FOCUS_REPLAY_IDENTITY_CONFLICT_MARKER = '__NANOFLOW_FOCUS_REPLAY_IDENTITY_CONFLICT_V1__:';
export const FOCUS_REPLAY_IDENTITY_CONFLICT_MESSAGE = '专注会话重放身份冲突，原操作与本地快照已保留等待核对';

export interface FocusReplayIdentityConflictEvidence {
  version: 1;
  operationId: string;
  serverOperationId: string | null;
  entityId: string;
  rpcStatus: string;
  rpcReason: string;
  payloadDigest: string | null;
  existingPayloadDigest: string | null;
  replayPayloadDigest: string | null;
  baseUpdatedAt: string | null;
}

export interface FocusReplayIdentityConflictEvidenceInput {
  operationId: string;
  serverOperationId?: string | null;
  entityId: string;
  rpcStatus: string;
  rpcReason: string;
  payloadDigest?: string | null;
  existingPayloadDigest?: string | null;
  replayPayloadDigest?: string | null;
  baseUpdatedAt?: string | null;
}

export type FocusReplayIdentityConflictEvidenceReadResult =
  | { status: 'none' }
  | { status: 'invalid'; reason: 'malformed-encoding' | 'invalid-shape' }
  | { status: 'valid'; evidence: FocusReplayIdentityConflictEvidence };

function boundedText(value: unknown, maxLength = 512): string | null {
  return typeof value === 'string' && value.length > 0 && value.length <= maxLength ? value : null;
}

function nullableBoundedText(value: unknown, maxLength = 512): string | null | undefined {
  if (value === null) return null;
  return boundedText(value, maxLength) ?? undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function createFocusReplayIdentityConflictEvidence(
  input: FocusReplayIdentityConflictEvidenceInput,
): FocusReplayIdentityConflictEvidence {
  return {
    version: 1,
    operationId: input.operationId,
    serverOperationId: input.serverOperationId ?? null,
    entityId: input.entityId,
    rpcStatus: input.rpcStatus,
    rpcReason: input.rpcReason,
    payloadDigest: input.payloadDigest ?? null,
    existingPayloadDigest: input.existingPayloadDigest ?? null,
    replayPayloadDigest: input.replayPayloadDigest ?? null,
    baseUpdatedAt: input.baseUpdatedAt ?? null,
  };
}

/** Append a bounded URI-JSON envelope so mismatch digests survive ActionQueue dead-letter serialization. */
export function buildFocusReplayIdentityConflictErrorMessage(
  evidence: FocusReplayIdentityConflictEvidence,
): string {
  const encoded = encodeURIComponent(JSON.stringify(evidence));
  return `${FOCUS_REPLAY_IDENTITY_CONFLICT_MESSAGE}（${evidence.rpcReason}） ${FOCUS_REPLAY_IDENTITY_CONFLICT_MARKER}${encoded}`;
}

export function readFocusReplayIdentityConflictEvidence(
  text: string | null | undefined,
): FocusReplayIdentityConflictEvidenceReadResult {
  if (!text) return { status: 'none' };
  const markerIndex = text.indexOf(FOCUS_REPLAY_IDENTITY_CONFLICT_MARKER);
  if (markerIndex < 0) return { status: 'none' };
  const encoded = text.slice(markerIndex + FOCUS_REPLAY_IDENTITY_CONFLICT_MARKER.length).split(/\s+/, 1)[0] ?? '';
  if (!encoded || encoded.length > 4096) return { status: 'invalid', reason: 'malformed-encoding' };

  let parsed: unknown;
  try {
    parsed = JSON.parse(decodeURIComponent(encoded)) as unknown;
  } catch {
    return { status: 'invalid', reason: 'malformed-encoding' };
  }
  if (!isRecord(parsed) || parsed['version'] !== 1) {
    return { status: 'invalid', reason: 'invalid-shape' };
  }

  const operationId = boundedText(parsed['operationId'], 128);
  const serverOperationId = nullableBoundedText(parsed['serverOperationId'], 128);
  const entityId = boundedText(parsed['entityId'], 128);
  const rpcStatus = boundedText(parsed['rpcStatus'], 64);
  const rpcReason = boundedText(parsed['rpcReason'], 128);
  const payloadDigest = nullableBoundedText(parsed['payloadDigest'], 128);
  const existingPayloadDigest = nullableBoundedText(parsed['existingPayloadDigest'], 128);
  const replayPayloadDigest = nullableBoundedText(parsed['replayPayloadDigest'], 128);
  const baseUpdatedAt = nullableBoundedText(parsed['baseUpdatedAt'], 128);
  if (!operationId || !entityId || !rpcStatus || !rpcReason
    || serverOperationId === undefined || payloadDigest === undefined
    || existingPayloadDigest === undefined || replayPayloadDigest === undefined
    || baseUpdatedAt === undefined) {
    return { status: 'invalid', reason: 'invalid-shape' };
  }

  return {
    status: 'valid',
    evidence: {
      version: 1,
      operationId,
      serverOperationId,
      entityId,
      rpcStatus,
      rpcReason,
      payloadDigest,
      existingPayloadDigest,
      replayPayloadDigest,
      baseUpdatedAt,
    },
  };
}
