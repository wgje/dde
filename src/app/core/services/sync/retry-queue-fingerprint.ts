/**
 * RetryQueueService 的「指纹 / 等价 / 分类」纯函数模块。
 *
 * 从 RetryQueueService「下切」出的无状态工具：用于重试项去重、刷新检测、错误分类与
 * 持久化前裁剪。全部纯函数（无 `this`、无副作用）。
 *
 * - areStringArraysEqual：顺序敏感的字符串数组相等
 * - buildRefreshFingerprint：严格刷新身份（同 buildStrictRefreshFingerprint）；不可证明的
 *   载荷返回 null，调用方必须 fail-closed，不得复用 operationId / preimage
 * - buildBlackBoxRetryDataFingerprint：黑匣子条目数据指纹（含 focusMeta 归一），用于重试 noop 判定
 * - classifyErrorType：把 Error 归类成网络/超时/网关/未知等类型标签（驱动退避策略）
 * - minifyItem：持久化前裁剪 task 项的 displayId（仅本地展示字段，不入库）
 *
 * 为什么抽离：AGENTS.md §12 单文件 ≤ 800 行硬线；RetryQueueService 长期越界，
 * 这些纯工具自洽且零依赖服务态，适合先行下切。
 */
import { Task, BlackBoxEntry } from '../../../../models';
import { isBrowserNetworkSuspendedError } from '../../../../utils/browser-network-suspension';
import { sha256HexSync } from '../../../../utils/sha256-sync';
import type { RetryQueueItem } from './retry-queue.service';

export const RETRY_QUEUE_REMOVAL_FENCE_STORAGE_KEY = 'nanoflow.retry-queue.removal-fences.v1';
export const RETRY_QUEUE_REMOVAL_FENCE_STORAGE_KEY_PREFIX = `${RETRY_QUEUE_REMOVAL_FENCE_STORAGE_KEY}.`;
export const RETRY_QUEUE_REMOVAL_FENCE_LEDGER_VERSION = 1 as const;
export const RETRY_QUEUE_REMOVAL_FENCE_OBSERVATION_THRESHOLD = 2048;

export type RetryQueueRemovalFenceState = 'pending' | 'settled';

export interface RetryQueuePersistedRemovalFenceRecord {
  readonly schemaVersion: 1;
  readonly ownerUserId: string;
  readonly queueId: string;
  readonly digest: string;
  readonly generation: number;
  readonly state: RetryQueueRemovalFenceState;
  readonly recordedAt: number;
}

export interface RetryQueueRemovalFenceLedger {
  readonly version: typeof RETRY_QUEUE_REMOVAL_FENCE_LEDGER_VERSION;
  readonly records: RetryQueuePersistedRemovalFenceRecord[];
}

export type RetryQueueRemovalFenceLedgerReadResult =
  | { readonly status: 'missing'; readonly records: [] }
  | { readonly status: 'parsed'; readonly records: RetryQueuePersistedRemovalFenceRecord[] }
  | { readonly status: 'malformed'; readonly records: [] };

export type RetryQueueLocalRemovalProofKind = 'strict' | 'structured';

export interface RetryQueueLocalRemovalDigestIdentity {
  readonly ownerUserId: string;
  readonly queueId: string;
  readonly operationIdPresence: string;
  readonly operationId: string | null;
  readonly proofKind: RetryQueueLocalRemovalProofKind;
  readonly proof: string;
}

export class RetryQueueLocalRemovalDigestError extends Error {
  constructor(message: string, readonly cause?: unknown) {
    super(message);
    this.name = 'RetryQueueLocalRemovalDigestError';
  }
}

const REMOVAL_FENCE_DIGEST_PATTERN = /^[0-9a-f]{64}$/;
const REMOVAL_FENCE_RECORD_KEY_SEPARATOR = '\u0000';

export function createRetryQueueLocalRemovalIdentityDigest(
  identity: RetryQueueLocalRemovalDigestIdentity,
): string {
  if (!identity.ownerUserId || !identity.queueId || !identity.proof) {
    throw new RetryQueueLocalRemovalDigestError('Removal fence identity is incomplete');
  }
  const canonical = JSON.stringify([
    'retry-queue.local-removal-fence.v1',
    identity.ownerUserId,
    identity.queueId,
    identity.operationIdPresence,
    identity.operationId,
    identity.proofKind,
    identity.proof,
  ]);
  let digest: string;
  try {
    digest = sha256HexSync(canonical);
  } catch (error) {
    throw new RetryQueueLocalRemovalDigestError('Removal fence SHA-256 failed', error);
  }
  if (!REMOVAL_FENCE_DIGEST_PATTERN.test(digest)) {
    throw new RetryQueueLocalRemovalDigestError('Removal fence SHA-256 returned an invalid digest');
  }
  return digest;
}

export function buildRetryQueueRemovalFenceRecordKey(
  ownerUserId: string,
  queueId: string,
  digest: string,
): string {
  return [ownerUserId, queueId, digest].join(REMOVAL_FENCE_RECORD_KEY_SEPARATOR);
}

export function getRetryQueueRemovalFenceStorageKeyPrefix(
  state: RetryQueueRemovalFenceState,
): string {
  return `${RETRY_QUEUE_REMOVAL_FENCE_STORAGE_KEY_PREFIX}${state}.`;
}

/**
 * Settled keys bind only the exact removal identity and are stable across writers.
 * Pending keys additionally bind one generation and observation timestamp so a
 * later writer can retain its own evidence without rewriting an earlier fence.
 */
export function buildRetryQueueRemovalFenceStorageKey(
  record: Pick<
    RetryQueuePersistedRemovalFenceRecord,
    'ownerUserId' | 'queueId' | 'digest' | 'state' | 'generation' | 'recordedAt'
  >,
): string {
  let keyDigest: string;
  try {
    const identityParts = [
      'retry-queue.removal-fence.storage-key.v1',
      record.ownerUserId,
      record.queueId,
      record.digest,
      record.state,
    ];
    if (record.state === 'pending') {
      identityParts.push(String(record.generation), String(record.recordedAt));
    }
    keyDigest = sha256HexSync(JSON.stringify(identityParts));
  } catch (error) {
    throw new RetryQueueLocalRemovalDigestError('Removal fence storage key hash failed', error);
  }
  return `${getRetryQueueRemovalFenceStorageKeyPrefix(record.state)}${keyDigest}`;
}

export type RetryQueueRemovalFenceStorageEntryReadResult =
  | { readonly status: 'missing'; readonly key: string; readonly record: null; readonly raw: null }
  | { readonly status: 'parsed'; readonly key: string; readonly record: RetryQueuePersistedRemovalFenceRecord; readonly raw: string }
  | { readonly status: 'malformed'; readonly key: string; readonly record: null; readonly raw: string | null };

export function parseRetryQueueRemovalFenceStorageEntry(
  key: string,
  raw: string | null,
): RetryQueueRemovalFenceStorageEntryReadResult {
  const parsed = parseRetryQueueRemovalFenceRecord(raw);
  if (parsed.status === 'missing') return { status: 'missing', key, record: null, raw: null };
  if (parsed.status === 'malformed') return { status: 'malformed', key, record: null, raw };
  let expectedKey: string;
  try {
    expectedKey = buildRetryQueueRemovalFenceStorageKey(parsed.record);
  } catch {
    return { status: 'malformed', key, record: null, raw };
  }
  if (expectedKey !== key) return { status: 'malformed', key, record: null, raw };
  return { status: 'parsed', key, record: parsed.record, raw: raw as string };
}
export function parseRetryQueueRemovalFenceRecord(
  raw: string | null,
):
  | { readonly status: 'missing'; readonly record: null }
  | { readonly status: 'parsed'; readonly record: RetryQueuePersistedRemovalFenceRecord }
  | { readonly status: 'malformed'; readonly record: null } {
  if (raw === null) return { status: 'missing', record: null };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { status: 'malformed', record: null };
  }
  return isPersistedRemovalFenceRecord(parsed)
    ? { status: 'parsed', record: parsed }
    : { status: 'malformed', record: null };
}

export function reduceRetryQueueRemovalFenceRecords(
  records: readonly RetryQueuePersistedRemovalFenceRecord[],
): RetryQueuePersistedRemovalFenceRecord[] {
  const byIdentity = new Map<string, RetryQueuePersistedRemovalFenceRecord>();
  for (const record of records) {
    if (!isPersistedRemovalFenceRecord(record)) {
      throw new RetryQueueLocalRemovalDigestError('Removal fence record is invalid');
    }
    const key = buildRetryQueueRemovalFenceRecordKey(
      record.ownerUserId,
      record.queueId,
      record.digest,
    );
    const existing = byIdentity.get(key);
    if (!existing || shouldPreferRemovalFenceRecord(record, existing)) {
      byIdentity.set(key, record);
    }
  }
  return sortRemovalFenceRecords([...byIdentity.values()]);
}

function shouldPreferRemovalFenceRecord(
  candidate: RetryQueuePersistedRemovalFenceRecord,
  existing: RetryQueuePersistedRemovalFenceRecord,
): boolean {
  if (candidate.state !== existing.state) return candidate.state === 'settled';
  return candidate.generation > existing.generation
    || (candidate.generation === existing.generation && candidate.recordedAt > existing.recordedAt);
}

export function parseRetryQueueRemovalFenceLedger(
  raw: string | null,
): RetryQueueRemovalFenceLedgerReadResult {
  if (raw === null) return { status: 'missing', records: [] };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { status: 'malformed', records: [] };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { status: 'malformed', records: [] };
  }
  const ledger = parsed as { version?: unknown; records?: unknown };
  if (ledger.version !== RETRY_QUEUE_REMOVAL_FENCE_LEDGER_VERSION || !Array.isArray(ledger.records)) {
    return { status: 'malformed', records: [] };
  }
  const byKey = new Map<string, RetryQueuePersistedRemovalFenceRecord>();
  for (const candidate of ledger.records) {
    if (!isPersistedRemovalFenceRecord(candidate, true)) return { status: 'malformed', records: [] };
    const normalized: RetryQueuePersistedRemovalFenceRecord = {
      schemaVersion: 1,
      ownerUserId: candidate.ownerUserId,
      queueId: candidate.queueId,
      digest: candidate.digest,
      generation: candidate.generation,
      state: candidate.state,
      recordedAt: candidate.recordedAt,
    };
    const key = buildRetryQueueRemovalFenceRecordKey(
      normalized.ownerUserId,
      normalized.queueId,
      normalized.digest,
    );
    const existing = byKey.get(key);
    if (!existing || shouldPreferRemovalFenceRecord(normalized, existing)) {
      byKey.set(key, normalized);
    }
  }
  return { status: 'parsed', records: sortRemovalFenceRecords([...byKey.values()]) };
}

export function serializeRetryQueueRemovalFenceLedger(
  records: readonly RetryQueuePersistedRemovalFenceRecord[],
): string {
  const byKey = new Map<string, RetryQueuePersistedRemovalFenceRecord>();
  for (const record of records) {
    if (!isPersistedRemovalFenceRecord(record)) {
      throw new RetryQueueLocalRemovalDigestError('Removal fence ledger record is invalid');
    }
    const key = buildRetryQueueRemovalFenceRecordKey(
      record.ownerUserId,
      record.queueId,
      record.digest,
    );
    const existing = byKey.get(key);
    if (!existing
      || record.generation > existing.generation
      || (record.generation === existing.generation
        && record.state === 'pending'
        && existing.state !== 'pending')) {
      byKey.set(key, record);
    }
  }
  const ledger: RetryQueueRemovalFenceLedger = {
    version: RETRY_QUEUE_REMOVAL_FENCE_LEDGER_VERSION,
    records: sortRemovalFenceRecords([...byKey.values()]),
  };
  return JSON.stringify(ledger);
}

function isPersistedRemovalFenceRecord(
  value: unknown,
  allowLegacyMissingSchemaVersion = false,
): value is RetryQueuePersistedRemovalFenceRecord {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return (record['schemaVersion'] === 1
    || (allowLegacyMissingSchemaVersion && record['schemaVersion'] === undefined))
    && typeof record['ownerUserId'] === 'string'
    && record['ownerUserId'].length > 0
    && typeof record['queueId'] === 'string'
    && record['queueId'].length > 0
    && typeof record['digest'] === 'string'
    && REMOVAL_FENCE_DIGEST_PATTERN.test(record['digest'])
    && typeof record['generation'] === 'number'
    && Number.isSafeInteger(record['generation'])
    && record['generation'] > 0
    && (record['state'] === 'pending' || record['state'] === 'settled')
    && typeof record['recordedAt'] === 'number'
    && Number.isFinite(record['recordedAt']);
}

function sortRemovalFenceRecords(
  records: RetryQueuePersistedRemovalFenceRecord[],
): RetryQueuePersistedRemovalFenceRecord[] {
  return records.sort((left, right) => {
    const leftKey = buildRetryQueueRemovalFenceRecordKey(left.ownerUserId, left.queueId, left.digest);
    const rightKey = buildRetryQueueRemovalFenceRecordKey(right.ownerUserId, right.queueId, right.digest);
    return leftKey.localeCompare(rightKey);
  });
}

export type RetryQueueDescriptorFailureReason =
  | 'accessor'
  | 'non-enumerable'
  | 'symbol-key'
  | 'symbol-value'
  | 'unsupported'
  | 'depth-limit'
  | 'node-limit'
  | 'inspection-error';

export type RetryQueueDescriptorInspection =
  | { readonly ok: true; readonly queueId: string | null }
  | {
    readonly ok: false;
    readonly queueId: string | null;
    readonly reason: RetryQueueDescriptorFailureReason;
    readonly path: string;
  };

export interface RetryQueueDescriptorInspectionLimits {
  readonly maxDepth?: number;
  readonly maxNodes?: number;
}

export class RetryQueueUnprovableDescriptorError extends Error {
  constructor(
    readonly reason: RetryQueueDescriptorFailureReason,
    readonly path: string,
    readonly queueId: string | null,
  ) {
    super(`RetryQueue descriptor proof failed at ${path}: ${reason}${queueId ? ` (${queueId})` : ''}`);
    this.name = 'RetryQueueUnprovableDescriptorError';
  }
}

interface DescriptorInspectionState {
  maxDepth: number;
  maxNodes: number;
  seen: WeakSet<object>;
  queueId: string | null;
}

interface DescriptorInspectionFailure {
  reason: RetryQueueDescriptorFailureReason;
  path: string;
}

interface DescriptorWorkItem {
  value: unknown;
  path: string;
  depth: number;
}

type DescriptorWorklistEnqueue = (
  value: unknown,
  path: string,
  depth: number,
) => DescriptorInspectionFailure | null;

const DEFAULT_DESCRIPTOR_MAX_DEPTH = 100;
const DEFAULT_DESCRIPTOR_MAX_NODES = 20_000;
const TYPED_ARRAY_PROTOTYPE = Object.getPrototypeOf(Uint8Array.prototype) as object;

/**
 * Bounded descriptor-only proof. It never reads a property value: only own keys,
 * descriptors, prototype links and built-in collection entries are inspected.
 * Traversal uses an explicit worklist to satisfy the iterative-only tree rule.
 */
export function inspectRetryQueueValueDescriptors(
  value: unknown,
  limits: RetryQueueDescriptorInspectionLimits = {},
): RetryQueueDescriptorInspection {
  const requestedDepth = limits.maxDepth;
  const requestedNodes = limits.maxNodes;
  const state: DescriptorInspectionState = {
    maxDepth: Number.isInteger(requestedDepth) && (requestedDepth as number) >= 0
      ? requestedDepth as number
      : DEFAULT_DESCRIPTOR_MAX_DEPTH,
    maxNodes: Number.isInteger(requestedNodes) && (requestedNodes as number) > 0
      ? requestedNodes as number
      : DEFAULT_DESCRIPTOR_MAX_NODES,
    seen: new WeakSet<object>(),
    queueId: null,
  };

  if (value && typeof value === 'object') {
    try {
      const idDescriptor = Object.getOwnPropertyDescriptor(value, 'id');
      if (idDescriptor && 'value' in idDescriptor && typeof idDescriptor.value === 'string') {
        state.queueId = idDescriptor.value;
      }
    } catch {
      return {
        ok: false,
        queueId: null,
        reason: 'inspection-error',
        path: '$.id',
      };
    }
  }

  const worklist: DescriptorWorkItem[] = [];
  let scheduledNodes = 0;
  const enqueue: DescriptorWorklistEnqueue = (nextValue, nextPath, nextDepth) => {
    if (nextDepth > state.maxDepth) return { reason: 'depth-limit', path: nextPath };
    scheduledNodes += 1;
    if (scheduledNodes > state.maxNodes) return { reason: 'node-limit', path: nextPath };
    worklist.push({ value: nextValue, path: nextPath, depth: nextDepth });
    return null;
  };

  let failure = enqueue(value, '$', 0);
  try {
    for (let index = 0; !failure && index < worklist.length; index += 1) {
      const workItem = worklist[index];
      const primitive = inspectDescriptorPrimitive(workItem.value, workItem.path);
      if (primitive.handled) {
        failure = primitive.failure;
        continue;
      }

      const object = workItem.value as object;
      if (state.seen.has(object)) continue;
      state.seen.add(object);

      let prototype: object | null;
      try {
        prototype = Object.getPrototypeOf(object);
      } catch {
        failure = { reason: 'inspection-error', path: workItem.path };
        break;
      }
      failure = inspectDescriptorObject(
        object,
        prototype,
        workItem.path,
        workItem.depth,
        enqueue,
      );
    }
  } catch {
    failure = { reason: 'inspection-error', path: '$' };
  }

  if (failure) {
    return { ok: false, queueId: state.queueId, reason: failure.reason, path: failure.path };
  }
  return { ok: true, queueId: state.queueId };
}

function inspectDescriptorPrimitive(
  value: unknown,
  path: string,
): { handled: boolean; failure: DescriptorInspectionFailure | null } {
  if (value === null) return { handled: true, failure: null };
  const valueType = typeof value;
  if (valueType === 'undefined' || valueType === 'boolean' || valueType === 'number'
    || valueType === 'string' || valueType === 'bigint') {
    return { handled: true, failure: null };
  }
  if (valueType === 'object') return { handled: false, failure: null };
  return {
    handled: true,
    failure: { reason: valueType === 'symbol' ? 'symbol-value' : 'unsupported', path },
  };
}

function inspectDescriptorObject(
  object: object,
  prototype: object | null,
  path: string,
  depth: number,
  enqueue: DescriptorWorklistEnqueue,
): DescriptorInspectionFailure | null {
  if (Array.isArray(object)) {
    return prototype === Array.prototype
      ? inspectArrayDescriptorGraph(object, path, depth, enqueue)
      : { reason: 'unsupported', path };
  }
  if (prototype === Map.prototype) return inspectMapDescriptorGraph(object as Map<unknown, unknown>, path, depth, enqueue);
  if (prototype === Set.prototype) return inspectSetDescriptorGraph(object as Set<unknown>, path, depth, enqueue);
  if (prototype === Date.prototype) return inspectDateDescriptorGraph(object, path);
  if (prototype === RegExp.prototype) return inspectRegExpDescriptorGraph(object, path);
  if (prototype === ArrayBuffer.prototype) return inspectEmptyOwnProperties(object, path);
  if (ArrayBuffer.isView(object)) return inspectArrayBufferViewDescriptorGraph(object, prototype, path, depth, enqueue);
  if (prototype === Object.prototype || prototype === null) {
    return inspectPlainObjectDescriptorGraph(object, path, depth, enqueue);
  }
  return { reason: 'unsupported', path };
}

function inspectPlainObjectDescriptorGraph(
  object: object,
  path: string,
  depth: number,
  enqueue: DescriptorWorklistEnqueue,
): DescriptorInspectionFailure | null {
  const own = readOwnPropertyDescriptors(object, path);
  if (own.failure) return own.failure;
  for (const [key, descriptor] of own.entries) {
    if (typeof key === 'symbol') return { reason: 'symbol-key', path: `${path}.<symbol>` };
    const childPath = `${path}.${key}`;
    const descriptorFailure = validateEnumerableDataDescriptor(descriptor, childPath);
    if (descriptorFailure) return descriptorFailure;
    const enqueueFailure = enqueue(descriptor.value, childPath, depth + 1);
    if (enqueueFailure) return enqueueFailure;
  }
  return null;
}

function inspectArrayDescriptorGraph(
  object: object,
  path: string,
  depth: number,
  enqueue: DescriptorWorklistEnqueue,
): DescriptorInspectionFailure | null {
  const own = readOwnPropertyDescriptors(object, path);
  if (own.failure) return own.failure;
  for (const [key, descriptor] of own.entries) {
    if (typeof key === 'symbol') return { reason: 'symbol-key', path: `${path}.<symbol>` };
    const childPath = `${path}.${key}`;
    if (key === 'length') {
      const failure = validateArrayLengthDescriptor(descriptor, childPath);
      if (failure) return failure;
      continue;
    }
    if (!isCanonicalArrayIndexKey(key)) return { reason: 'unsupported', path: childPath };
    const descriptorFailure = validateEnumerableDataDescriptor(descriptor, childPath);
    if (descriptorFailure) return descriptorFailure;
    const enqueueFailure = enqueue(descriptor.value, childPath, depth + 1);
    if (enqueueFailure) return enqueueFailure;
  }
  return null;
}

function inspectMapDescriptorGraph(
  map: Map<unknown, unknown>,
  path: string,
  depth: number,
  enqueue: DescriptorWorklistEnqueue,
): DescriptorInspectionFailure | null {
  const ownFailure = inspectEmptyOwnProperties(map, path);
  if (ownFailure) return ownFailure;
  let iterator: IterableIterator<[unknown, unknown]>;
  try {
    iterator = Map.prototype.entries.call(map) as IterableIterator<[unknown, unknown]>;
  } catch {
    return { reason: 'inspection-error', path };
  }
  let index = 0;
  try {
    for (const [key, value] of iterator) {
      const keyFailure = enqueue(key, `${path}.<map-key:${index}>`, depth + 1);
      if (keyFailure) return keyFailure;
      const valueFailure = enqueue(value, `${path}.<map-value:${index}>`, depth + 1);
      if (valueFailure) return valueFailure;
      index += 1;
    }
  } catch {
    return { reason: 'inspection-error', path };
  }
  return null;
}

function inspectSetDescriptorGraph(
  set: Set<unknown>,
  path: string,
  depth: number,
  enqueue: DescriptorWorklistEnqueue,
): DescriptorInspectionFailure | null {
  const ownFailure = inspectEmptyOwnProperties(set, path);
  if (ownFailure) return ownFailure;
  let iterator: IterableIterator<unknown>;
  try {
    iterator = Set.prototype.values.call(set) as IterableIterator<unknown>;
  } catch {
    return { reason: 'inspection-error', path };
  }
  let index = 0;
  try {
    for (const value of iterator) {
      const failure = enqueue(value, `${path}.<set:${index}>`, depth + 1);
      if (failure) return failure;
      index += 1;
    }
  } catch {
    return { reason: 'inspection-error', path };
  }
  return null;
}

function inspectDateDescriptorGraph(object: object, path: string): DescriptorInspectionFailure | null {
  const ownFailure = inspectEmptyOwnProperties(object, path);
  if (ownFailure) return ownFailure;
  try {
    Date.prototype.getTime.call(object);
  } catch {
    return { reason: 'inspection-error', path };
  }
  return null;
}

function inspectRegExpDescriptorGraph(object: object, path: string): DescriptorInspectionFailure | null {
  const own = readOwnPropertyDescriptors(object, path);
  if (own.failure) return own.failure;
  if (own.entries.length === 0) return null;
  const [key, descriptor] = own.entries[0];
  if (typeof key === 'symbol') return { reason: 'symbol-key', path: `${path}.<symbol>` };
  if (own.entries.length !== 1 || key !== 'lastIndex') {
    return { reason: 'unsupported', path: `${path}.${key}` };
  }
  if (!('value' in descriptor)) return { reason: 'accessor', path: `${path}.${key}` };
  if (descriptor.enumerable === true) return { reason: 'unsupported', path: `${path}.${key}` };
  if (typeof descriptor.value !== 'number') return { reason: 'inspection-error', path: `${path}.${key}` };
  return null;
}

function inspectArrayBufferViewDescriptorGraph(
  object: object,
  prototype: object | null,
  path: string,
  depth: number,
  enqueue: DescriptorWorklistEnqueue,
): DescriptorInspectionFailure | null {
  if (prototype === DataView.prototype) return inspectEmptyOwnProperties(object, path);
  if (prototype === null || Object.getPrototypeOf(prototype) !== TYPED_ARRAY_PROTOTYPE) {
    return { reason: 'unsupported', path };
  }
  const own = readOwnPropertyDescriptors(object, path);
  if (own.failure) return own.failure;
  for (const [key, descriptor] of own.entries) {
    if (typeof key === 'symbol') return { reason: 'symbol-key', path: `${path}.<symbol>` };
    if (!isCanonicalArrayIndexKey(key)) return { reason: 'unsupported', path: `${path}.${key}` };
    const childPath = `${path}.${key}`;
    const descriptorFailure = validateEnumerableDataDescriptor(descriptor, childPath);
    if (descriptorFailure) return descriptorFailure;
    const enqueueFailure = enqueue(descriptor.value, childPath, depth + 1);
    if (enqueueFailure) return enqueueFailure;
  }
  return null;
}

function inspectEmptyOwnProperties(object: object, path: string): DescriptorInspectionFailure | null {
  const own = readOwnPropertyDescriptors(object, path);
  if (own.failure) return own.failure;
  if (own.entries.length === 0) return null;
  const [key, descriptor] = own.entries[0];
  if (typeof key === 'symbol') return { reason: 'symbol-key', path: `${path}.<symbol>` };
  if (!('value' in descriptor)) return { reason: 'accessor', path: `${path}.${key}` };
  if (descriptor.enumerable !== true) return { reason: 'non-enumerable', path: `${path}.${key}` };
  return { reason: 'unsupported', path: `${path}.${key}` };
}

function readOwnPropertyDescriptors(
  object: object,
  path: string,
): { entries: Array<[string | symbol, PropertyDescriptor]>; failure: DescriptorInspectionFailure | null } {
  let keys: Array<string | symbol>;
  try {
    keys = Reflect.ownKeys(object);
  } catch {
    return { entries: [], failure: { reason: 'inspection-error', path } };
  }
  const entries: Array<[string | symbol, PropertyDescriptor]> = [];
  for (const key of keys) {
    let descriptor: PropertyDescriptor | undefined;
    try {
      descriptor = Object.getOwnPropertyDescriptor(object, key);
    } catch {
      return { entries: [], failure: { reason: 'inspection-error', path } };
    }
    if (!descriptor) return { entries: [], failure: { reason: 'inspection-error', path } };
    entries.push([key, descriptor]);
  }
  return { entries, failure: null };
}

function validateEnumerableDataDescriptor(
  descriptor: PropertyDescriptor,
  path: string,
): DescriptorInspectionFailure | null {
  if (!('value' in descriptor)) return { reason: 'accessor', path };
  if (descriptor.enumerable !== true) return { reason: 'non-enumerable', path };
  return null;
}

function validateArrayLengthDescriptor(
  descriptor: PropertyDescriptor,
  path: string,
): DescriptorInspectionFailure | null {
  if (!('value' in descriptor)) return { reason: 'accessor', path };
  if (descriptor.enumerable === true || typeof descriptor.value !== 'number') {
    return { reason: 'inspection-error', path };
  }
  return null;
}

function isCanonicalArrayIndexKey(key: string): boolean {
  if (!/^(0|[1-9]\d*)$/.test(key)) return false;
  const index = Number(key);
  return Number.isSafeInteger(index) && index >= 0 && index < 4294967295 && String(index) === key;
}

export function areStringArraysEqual(left: string[] | undefined, right: string[] | undefined): boolean {
  const leftValues = left ?? [];
  const rightValues = right ?? [];
  if (leftValues.length !== rightValues.length) {
    return false;
  }

  return leftValues.every((value, index) => value === rightValues[index]);
}

/**
 * Refresh identity used by merge/refresh paths. Strict: a payload that a JSON mirror
 * cannot prove (Map/Set/Date/non-finite/class/cycle) returns null, so callers must
 * fail closed instead of reusing an operationId or preimage they cannot prove.
 */
export function buildRefreshFingerprint(item: RetryQueueItem): string | null {
  return buildStrictRefreshFingerprint(item);
}

/**
 * Immutable mutation identity: the strict refresh fingerprint plus an explicit AQS
 * presence/value pair. Returns null when any part cannot be serialized (Map/Set/Date,
 * non-finite numbers, cycles, BigInt, throwing getters), so callers must treat
 * "unknown" as "cannot prove the preimage" and neither delete nor restore.
 */
export function buildMutationFingerprint(item: RetryQueueItem): string | null {
  const refresh = buildStrictRefreshFingerprint(item);
  if (refresh === null) return null;
  let fingerprint: string | null = null;
  try {
    const reservations = buildValidatedReservationPart(item);
    if (reservations !== null) {
      fingerprint = `${refresh}|${reservations}`;
    }
  } catch {
    // Unknown mutation identity is not a swallowed business failure: callers must
    // skip delete/rollback when the preimage cannot be proven.
    fingerprint = null;
  }
  return fingerprint;
}

/** Payload-only strict JSON proof; envelope fields may still be repaired on load. */
export function isRetryQueuePayloadJsonProvable(item: Pick<RetryQueueItem, 'data'>): boolean {
  if (!inspectRetryQueueValueDescriptors(item).ok) return false;
  try {
    return buildStrictJsonSignature(item?.data) !== null;
  } catch {
    return false;
  }
}

/**
 * Structural identity for values IndexedDB can clone but a JSON mirror cannot
 * represent (Map/Set/Date/cycles/shared references). This is only for durable-store
 * merge/digest decisions; execution remains fail-closed via buildMutationFingerprint.
 */
export function buildStructuredMutationFingerprint(item: RetryQueueItem): string | null {
  if (!inspectRetryQueueValueDescriptors(item).ok) return null;
  let result: string | null = null;
  try {
    if (!item || typeof item !== 'object') return null;
    let normalized: unknown = item;
    if (item.type === 'task' && isPlainRecord(item.data)) {
      const data = { ...item.data };
      delete data['displayId'];
      normalized = { ...item, data };
    }
    const context: StructuredSignatureContext = {
      seen: new WeakMap<object, number>(),
      nextObjectId: 1,
      nodes: 0,
    };
    const signature = buildStructuredValueSignature(normalized, context, 0);
    result = signature === null ? null : 'structured:' + signature;
  } catch {
    result = null;
  }
  return result;
}

interface StructuredSignatureContext {
  seen: WeakMap<object, number>;
  nextObjectId: number;
  nodes: number;
}

function buildStructuredValueSignature(
  value: unknown,
  context: StructuredSignatureContext,
  depth: number,
): string | null {
  context.nodes += 1;
  if (context.nodes > 20_000 || depth > 100) return null;
  const primitive = buildStructuredPrimitiveSignature(value);
  if (primitive !== undefined) return primitive;
  if (!value || typeof value !== 'object') return null;
  const reference = context.seen.get(value);
  if (reference !== undefined) return 'ref:' + String(reference);
  context.seen.set(value, context.nextObjectId++);
  if (value instanceof Date) return buildStructuredDateSignature(value);
  if (value instanceof RegExp) return 'regexp:' + value.source + '/' + value.flags;
  if (Array.isArray(value)) return buildStructuredArraySignature(value, context, depth);
  if (value instanceof Map) return buildStructuredMapSignature(value, context, depth);
  if (value instanceof Set) return buildStructuredSetSignature(value, context, depth);
  if (value instanceof ArrayBuffer) return 'arraybuffer:' + bytesToHex(new Uint8Array(value));
  if (ArrayBuffer.isView(value)) return buildStructuredViewSignature(value);
  return buildStructuredPlainObjectSignature(value, context, depth);
}

function buildStructuredPrimitiveSignature(value: unknown): string | null | undefined {
  if (value === null) return 'null';
  const kind = typeof value;
  if (kind === 'undefined') return 'undef';
  if (kind === 'string') return 'str:' + JSON.stringify(value);
  if (kind === 'boolean') return value === true ? 'bool:true' : 'bool:false';
  if (kind === 'number') {
    const numeric = value as number;
    if (Number.isNaN(numeric)) return 'num:NaN';
    if (numeric === Number.POSITIVE_INFINITY) return 'num:+Infinity';
    if (numeric === Number.NEGATIVE_INFINITY) return 'num:-Infinity';
    if (Object.is(numeric, -0)) return 'num:-0';
    return 'num:' + String(numeric);
  }
  if (kind === 'bigint') return 'bigint:' + String(value);
  return kind === 'object' ? undefined : null;
}

function buildStructuredDateSignature(value: Date): string {
  const time = Date.prototype.getTime.call(value);
  return Number.isFinite(time) ? 'date:' + String(time) : 'date:NaN';
}

function buildStructuredArraySignature(
  value: unknown[],
  context: StructuredSignatureContext,
  depth: number,
): string | null {
  const parts: string[] = [];
  for (let index = 0; index < value.length; index += 1) {
    if (!Object.prototype.hasOwnProperty.call(value, index)) {
      parts.push('hole');
      continue;
    }
    const part = buildStructuredValueSignature(value[index], context, depth + 1);
    if (part === null) return null;
    parts.push(part);
  }
  return 'array:[' + parts.join(',') + ']';
}

function buildStructuredMapSignature(
  value: Map<unknown, unknown>,
  context: StructuredSignatureContext,
  depth: number,
): string | null {
  const parts: string[] = [];
  for (const [key, entryValue] of value) {
    const keyPart = buildStructuredValueSignature(key, context, depth + 1);
    const valuePart = buildStructuredValueSignature(entryValue, context, depth + 1);
    if (keyPart === null || valuePart === null) return null;
    parts.push(keyPart + '=>' + valuePart);
  }
  return 'map:[' + parts.join(',') + ']';
}

function buildStructuredSetSignature(
  value: Set<unknown>,
  context: StructuredSignatureContext,
  depth: number,
): string | null {
  const parts: string[] = [];
  for (const entryValue of value) {
    const part = buildStructuredValueSignature(entryValue, context, depth + 1);
    if (part === null) return null;
    parts.push(part);
  }
  return 'set:[' + parts.join(',') + ']';
}

function buildStructuredPlainObjectSignature(
  value: object,
  context: StructuredSignatureContext,
  depth: number,
): string | null {
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return null;
  const record = value as Record<string, unknown>;
  const parts: string[] = [];
  for (const key of Object.keys(record).sort()) {
    const part = buildStructuredValueSignature(record[key], context, depth + 1);
    if (part === null) return null;
    parts.push(JSON.stringify(key) + ':' + part);
  }
  return 'object:{' + parts.join(',') + '}';
}

function buildStructuredViewSignature(value: ArrayBufferView): string | null {
  const bytes = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  return 'view:' + value.constructor.name + ':' + bytesToHex(bytes);
}

function bytesToHex(bytes: Uint8Array): string {
  let result = '';
  for (const byte of bytes) result += byte.toString(16).padStart(2, '0');
  return result;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

const QUEUE_ITEM_TYPES = new Set(['task', 'project', 'connection', 'blackbox']);
const RETRYABLE_ENTITY_TYPES = new Set(['task', 'project', 'connection']);
const RESERVATION_KEYS = 'actionId,actionOperationId,entityId,entityType,ownerUserId,retryItems,token';
const RETRY_IDENTITY_KEYS = 'id,operationId';

/**
 * Validates the persisted reservation contract instead of serializing arbitrary
 * values: dense object arrays only, exact key sets, non-empty strings, finite shape.
 * Unknown extras or malformed values yield null so callers fail closed.
 */
function buildValidatedReservationPart(item: RetryQueueItem): string | null {
  const reservations = item.actionQueueSupersessions;
  // Missing and empty are different evidence states and never collapse.
  if (reservations === undefined) return JSON.stringify({ present: false });
  if (!Array.isArray(reservations)) return null;
  const tuples: string[][] = [];
  const seenTokens = new Set<string>();
  for (const reservation of reservations) {
    if (!reservation || typeof reservation !== 'object' || Array.isArray(reservation)) return null;
    const value = reservation as unknown as Record<string, unknown>;
    if (Object.keys(value).sort().join(',') !== RESERVATION_KEYS) return null;
    const token = value['token'];
    const ownerUserId = value['ownerUserId'];
    const entityType = value['entityType'];
    const entityId = value['entityId'];
    const actionId = value['actionId'];
    const actionOperationId = value['actionOperationId'];
    if (typeof token !== 'string' || token.length === 0
      || typeof ownerUserId !== 'string' || ownerUserId.length === 0
      || typeof entityType !== 'string' || !RETRYABLE_ENTITY_TYPES.has(entityType)
      || typeof entityId !== 'string' || entityId.length === 0
      || typeof actionId !== 'string' || actionId.length === 0
      || typeof actionOperationId !== 'string' || actionOperationId.length === 0) return null;
    if (seenTokens.has(token)) return null;
    seenTokens.add(token);
    const retryItems = value['retryItems'];
    if (!Array.isArray(retryItems) || retryItems.length === 0) return null;
    const identities: string[][] = [];
    for (const identity of retryItems) {
      if (!identity || typeof identity !== 'object' || Array.isArray(identity)) return null;
      const identityValue = identity as unknown as Record<string, unknown>;
      if (Object.keys(identityValue).sort().join(',') !== RETRY_IDENTITY_KEYS) return null;
      const id = identityValue['id'];
      const operationId = identityValue['operationId'];
      if (typeof id !== 'string' || id.length === 0
        || typeof operationId !== 'string' || operationId.length === 0) return null;
      identities.push([id, operationId]);
    }
    tuples.push([token, ownerUserId, entityType, entityId, actionId, actionOperationId, JSON.stringify(identities)]);
  }
  tuples.sort((left, right) => left[0] < right[0] ? -1 : left[0] > right[0] ? 1 : 0);
  return JSON.stringify({ present: true, items: tuples });
}
/**
 * Strict refresh identity for preimage decisions. Unlike `buildRefreshFingerprint`
 * (kept lenient for existing call sites), this rejects payloads a JSON mirror cannot
 * represent faithfully: non-finite numbers, Map/Set/RegExp/class instances, cycles
 * and throwing getters. Callers must treat null as "cannot prove the preimage" and
 * neither delete nor roll back by it.
 */
export function buildStrictRefreshFingerprint(item: RetryQueueItem): string | null {
  if (!inspectRetryQueueValueDescriptors(item).ok) return null;
  let fingerprint: string | null = null;
  try {
    const envelope = buildStrictQueueEnvelope(item);
    const data = envelope === null ? null : buildStrictJsonSignature(item.data);
    if (envelope !== null && data !== null) {
      fingerprint = `${envelope}|${data}`;
    }
  } catch {
    // Unprovable payload: callers must not infer equality or a preimage from it.
    fingerprint = null;
  }
  return fingerprint;
}

/**
 * True only when both sides yield a strict, provable identity and those identities
 * are equal. `null` (unprovable) never equals anything, including another null.
 */
export function areStrictRefreshIdentitiesEqual(left: RetryQueueItem, right: RetryQueueItem): boolean {
  const leftFingerprint = buildStrictRefreshFingerprint(left);
  const rightFingerprint = buildStrictRefreshFingerprint(right);
  return leftFingerprint !== null && leftFingerprint === rightFingerprint;
}

function buildStrictQueueEnvelope(item: RetryQueueItem): string | null {
  if (!QUEUE_ITEM_TYPES.has(item.type)) return null;
  if (typeof item.operation !== 'string' || item.operation.length === 0) return null;
  if (typeof item.operationId !== 'string' || item.operationId.length === 0) return null;
  if (!Number.isFinite(item.createdAt)) return null;
  if (item.projectId !== undefined && typeof item.projectId !== 'string') return null;
  if (item.sourceUserId !== undefined && typeof item.sourceUserId !== 'string') return null;
  if (item.writeIntent !== undefined && typeof item.writeIntent !== 'string') return null;

  let taskIds: string[] = [];
  if (item.taskIdsToDelete !== undefined) {
    if (!Array.isArray(item.taskIdsToDelete)) return null;
    for (const taskId of item.taskIdsToDelete) {
      if (typeof taskId !== 'string') return null;
    }
    taskIds = [...item.taskIdsToDelete].sort();
  }

  let deleteBaselines: Array<[string, string | null]> = [];
  if (item.taskDeleteBaseUpdatedAtMap !== undefined) {
    const map = item.taskDeleteBaseUpdatedAtMap;
    if (!map || typeof map !== 'object' || Array.isArray(map)) return null;
    for (const [taskId, value] of Object.entries(map)) {
      // Missing, undefined and null baselines collapse because a JSON mirror cannot
      // persist the difference and all three mean "no known baseline".
      if (value !== undefined && value !== null && typeof value !== 'string') return null;
      deleteBaselines.push([taskId, value ?? null]);
    }
    deleteBaselines = deleteBaselines
      .sort((left, right) => left[0] < right[0] ? -1 : left[0] > right[0] ? 1 : 0);
  }

  // JSON encoding of a tuple keeps separators inside values from colliding.
  return JSON.stringify([
    item.type,
    item.operation,
    item.operationId,
    item.createdAt,
    item.projectId ?? null,
    item.sourceUserId ?? null,
    item.writeIntent ?? null,
    taskIds,
    deleteBaselines,
  ]);
}

/**
 * Type-tagged, JSON-mirror-stable signature. Object properties whose value is
 * `undefined` are omitted and array `undefined` entries become null, matching what
 * the JSON localStorage mirror can represent, so a fingerprint never changes merely
 * because an item passed through the mirror. Values a JSON mirror cannot represent
 * faithfully (Map/Set/RegExp/class instances, non-finite numbers, cycles, getters
 * that throw) return null.
 */
function buildStrictJsonSignature(value: unknown, active: Set<object> = new Set()): string | null {
  if (value === null) return 'null';
  const valueType = typeof value;
  if (valueType === 'string') return `str:${JSON.stringify(value)}`;
  if (valueType === 'boolean') return value === true ? 'bool:true' : 'bool:false';
  if (valueType === 'number') {
    const numeric = value as number;
    if (!Number.isFinite(numeric)) return null;
    // JSON.stringify writes -0 as 0; keep fingerprints mirror-stable.
    return `num:${String(numeric)}`;
  }
  // undefined, function, symbol and bigint are not faithful JSON evidence.
  if (valueType !== 'object') return null;

  const candidate = value as object;
  if (active.has(candidate)) return null; // cyclic evidence is not provable
  active.add(candidate);
  try {
    if (Array.isArray(candidate)) {
      const parts: string[] = [];
      for (let index = 0; index < candidate.length; index += 1) {
        const element = (candidate as unknown[])[index];
        if (element === undefined) {
          // JSON.stringify writes null for undefined array entries.
          parts.push('null');
          continue;
        }
        const part = buildStrictJsonSignature(element, active);
        if (part === null) return null;
        parts.push(part);
      }
      return `arr:[${parts.join(',')}]`;
    }
    // A Date only survives a JSON mirror as an ISO string, so encoding it as a date
    // would make the same payload look changed after a mirror round-trip (or swapped
    // with a string). Treat it as unprovable instead of inventing an identity.
    if (candidate instanceof Date) return null;
    const prototype = Object.getPrototypeOf(candidate);
    // Map/Set/RegExp/typed arrays/class instances serialize to "{}" in JSON and are
    // therefore indistinguishable from an empty object: refuse to fingerprint them.
    if (prototype !== Object.prototype && prototype !== null) return null;
    const record = candidate as Record<string, unknown>;
    const parts: string[] = [];
    for (const key of Object.keys(record).sort()) {
      const property = record[key];
      if (property === undefined) continue; // JSON.stringify drops undefined object values
      const part = buildStrictJsonSignature(property, active);
      if (part === null) return null;
      parts.push(`${JSON.stringify(key)}:${part}`);
    }
    return `obj:{${parts.join(',')}}`;
  } finally {
    active.delete(candidate);
  }
}

/**
 * Strict signature that additionally proves the value survives a JSON round-trip
 * unchanged. Returns null for anything a mirror would silently rewrite (Map/Set,
 * Date, non-finite numbers, class instances, cycles), so callers can refuse to
 * digest, archive or confirm evidence they cannot prove byte-for-byte.
 */
export function buildStrictJsonMirrorSignature(value: unknown): string | null {
  if (!inspectRetryQueueValueDescriptors(value).ok) return null;
  const direct = buildStrictJsonSignature(value);
  if (direct === null) return null;
  let signature: string | null = null;
  try {
    const mirrored: unknown = JSON.parse(JSON.stringify(value));
    signature = buildStrictJsonSignature(mirrored) === direct ? direct : null;
  } catch {
    // A value that cannot be stringified and parsed back has no provable mirror form.
    signature = null;
  }
  return signature;
}


export function buildBlackBoxRetryDataFingerprint(entry: BlackBoxEntry): string {
  const focusMeta = entry.focusMeta
    ? {
        source: entry.focusMeta.source,
        sessionId: entry.focusMeta.sessionId,
        title: entry.focusMeta.title,
        detail: entry.focusMeta.detail ?? null,
        lane: entry.focusMeta.lane,
        expectedMinutes: entry.focusMeta.expectedMinutes ?? null,
        waitMinutes: entry.focusMeta.waitMinutes ?? null,
        cognitiveLoad: entry.focusMeta.cognitiveLoad,
        dockEntryId: entry.focusMeta.dockEntryId,
      }
    : null;

  return JSON.stringify({
    id: entry.id,
    projectId: entry.projectId ?? null,
    userId: entry.userId,
    content: entry.content,
    date: entry.date,
    createdAt: entry.createdAt,
    updatedAt: entry.updatedAt,
    completedAt: entry.completedAt ?? null,
    isRead: entry.isRead,
    isCompleted: entry.isCompleted,
    isArchived: entry.isArchived,
    snoozeUntil: entry.snoozeUntil ?? null,
    snoozeCount: entry.snoozeCount ?? 0,
    deletedAt: entry.deletedAt ?? null,
    syncStatus: entry.syncStatus ?? null,
    localCreatedAt: entry.localCreatedAt ?? null,
    originalAudioDuration: entry.originalAudioDuration ?? null,
    focusMeta,
  });
}

export function classifyErrorType(error: Error): string {
  if (isBrowserNetworkSuspendedError(error)) {
    return 'BrowserNetworkSuspendedError';
  }

  const msg = (error.message || '').toLowerCase();
  if (msg.includes('failed to fetch') || msg.includes('network')) return 'NetworkError';
  if (msg.includes('timeout') || msg.includes('timed out') || msg.includes('超时')) return 'NetworkTimeoutError';
  if (msg.includes('504')) return 'GatewayError';
  if (msg.includes('503')) return 'ServiceUnavailableError';
  if (msg.includes('offline') || msg.includes('no connection')) return 'NetworkError';
  return 'UnknownError';
}

export function minifyItem(item: RetryQueueItem): RetryQueueItem {
  if (!inspectRetryQueueValueDescriptors(item).ok) return item;
  if (!item || typeof item !== 'object' || item.type !== 'task' || !isPlainRecord(item.data)) {
    return item;
  }
  if (!Object.prototype.hasOwnProperty.call(item.data, 'displayId')) {
    return item;
  }

  const { displayId: _drop, ...taskWithoutDisplayId } = item.data;
  return {
    ...item,
    data: taskWithoutDisplayId as unknown as Task
  };
}
