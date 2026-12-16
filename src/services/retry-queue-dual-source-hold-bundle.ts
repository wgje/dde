import { isValidUUID } from '../utils/validation';
import {
  boundedRetryQueueDualSourceUtf8ByteLength,
  readRetryQueueDualSourceRawSnapshot,
  RETRY_QUEUE_DUAL_SOURCE_RAW_LIMITS,
  RETRY_QUEUE_DUAL_SOURCE_RAW_SNAPSHOT_SCHEMA_VERSION,
  type RetryQueueDualSourceRawSnapshot,
} from './data-safety-indexeddb-retry-queue-local-state';
import { resolveRetryQueueRowOwner } from './retry-queue-row-owner.helper';

export const RETRY_QUEUE_DUAL_SOURCE_HOLD_BUNDLE_SCHEMA_VERSION = 1 as const;
export const RETRY_QUEUE_DUAL_SOURCE_HOLD_BUNDLE_KIND = 'retry-queue-dual-source-hold' as const;
export const RETRY_QUEUE_DUAL_SOURCE_HOLD_BUNDLE_MAX_TEXT_BYTES = 24 * 1024 * 1024;
export const RETRY_QUEUE_STRUCTURED_RAW_ENCODING = 'lossless-tagged-json-v1' as const;

export interface RetryQueueStructuredRawRowsEncoding {
  encoding: typeof RETRY_QUEUE_STRUCTURED_RAW_ENCODING;
  itemCount: number;
  byteLength: number;
  rawJson: string;
}

const MAX_ENCODED_SOURCE_BYTES = 8 * 1024 * 1024;
const MAX_VALUE_NODES = 100_000;
const MAX_VALUE_DEPTH = 100;
const MAX_VALUE_STRING_BYTES = RETRY_QUEUE_DUAL_SOURCE_RAW_LIMITS.maxSourceBytes;
const MAX_SOURCE_ITEMS = RETRY_QUEUE_DUAL_SOURCE_RAW_LIMITS.maxItemsPerSource;
const MAX_ARRAY_LENGTH = 10_000;
const MAX_CHANGED_TOP_LEVEL_KEYS = 32;
const SHA256_PATTERN = /^sha256:[a-f0-9]{64}$/;

export type RetryQueueDualSourceHoldErrorCode =
  | 'invalid-owner'
  | 'invalid-owner-fence'
  | 'owner-fence-changed'
  | 'owner-fence-changed-after-commit'
  | 'owner-mismatch'
  | 'invalid-client-id'
  | 'invalid-captured-at'
  | 'snapshot-schema-invalid'
  | 'snapshot-incomplete'
  | 'local-storage-unparseable'
  | 'source-too-large'
  | 'unsupported-source-value'
  | 'decode-budget-exceeded'
  | 'bundle-too-large'
  | 'invalid-bundle'
  | 'non-canonical-bundle'
  | 'digest-mismatch'
  | 'digest-unavailable'
  | 'hold-store-unavailable'
  | 'hold-store-conflict'
  | 'hold-store-commit-unknown';

export class RetryQueueDualSourceHoldError extends Error {
  constructor(readonly code: RetryQueueDualSourceHoldErrorCode) {
    super(`RetryQueue dual-source hold rejected: ${code}`);
    this.name = 'RetryQueueDualSourceHoldError';
  }
}

export class RetryQueueDualSourceHoldPostCommitError extends RetryQueueDualSourceHoldError {
  readonly persisted = true;

  constructor(readonly restoreStatus: 'persisted' | 'idempotent') {
    super('owner-fence-changed-after-commit');
    this.name = 'RetryQueueDualSourceHoldPostCommitError';
  }
}

export interface RetryQueueDualSourceHoldOwnerFenceIdentity {
  readonly ownerUserId: string;
  readonly authIdentityFence: string;
  readonly epoch: number;
}

export interface RetryQueueDualSourceHoldOwnerFence extends RetryQueueDualSourceHoldOwnerFenceIdentity {
  readonly verify: (captured: RetryQueueDualSourceHoldOwnerFenceIdentity) => boolean;
}

export type RetryQueueDualSourceHoldSourceStatus = 'captured' | 'missing';

export interface RetryQueueDualSourceHoldCoverage {
  complete: true;
  ownerScopedPayloadsOnly: true;
  bothSourcesCaptured: boolean;
  indexedDbStatus: RetryQueueDualSourceHoldSourceStatus;
  localStorageStatus: RetryQueueDualSourceHoldSourceStatus;
  quarantinedForeignItemCount: number;
  quarantinedUnknownOwnerItemCount: number;
}

export interface RetryQueueDualSourceHoldSource {
  status: RetryQueueDualSourceHoldSourceStatus;
  encoding: 'lossless-tagged-json-v1';
  itemCount: number;
  byteLength: number | null;
  rawJson: string;
  rawDigest: string | null;
}

export interface RetryQueueDualSourceHoldBundle {
  schemaVersion: typeof RETRY_QUEUE_DUAL_SOURCE_HOLD_BUNDLE_SCHEMA_VERSION;
  exportKind: typeof RETRY_QUEUE_DUAL_SOURCE_HOLD_BUNDLE_KIND;
  restorableTo: 'hold-only';
  selection: 'none';
  contentDigest: string;
  bundleDigest: string;
  clientId: string;
  capturedAt: string;
  ownerUserId: string;
  coverage: RetryQueueDualSourceHoldCoverage;
  sources: {
    indexedDb: RetryQueueDualSourceHoldSource;
    localStorage: RetryQueueDualSourceHoldSource;
  };
}

export interface RetryQueueDualSourceHoldSummary {
  ownerUserId: string;
  contentDigest: string;
  bundleDigest: string;
  restorableTo: 'hold-only';
  state: 'held';
  complete: boolean;
  bothSourcesCaptured: boolean;
  indexedDbItemCount: number;
  localStorageItemCount: number;
  sharedQueueIdCount: number;
  sharedSameOperationIdCount: number;
  sharedDifferentOperationIdCount: number;
  sharedChangedTopLevelKeys: string[];
  indexedDbOnlyQueueIdCount: number;
  localStorageOnlyQueueIdCount: number;
  quarantinedForeignItemCount: number;
  quarantinedUnknownOwnerItemCount: number;
}

export interface RetryQueueDualSourceDecodedHoldBundle {
  bundle: RetryQueueDualSourceHoldBundle;
  summary: RetryQueueDualSourceHoldSummary;
  sources: {
    indexedDbRows: unknown[];
    localStorageRows: unknown[];
  };
}

export interface RetryQueueDualSourceHoldBundleInput {
  ownerUserId: string;
  snapshot: RetryQueueDualSourceRawSnapshot;
  clientId?: string;
  capturedAt?: string;
}

export interface CaptureRetryQueueDualSourceHoldBundleOptions {
  clientId?: string;
  capturedAt?: string;
  readSnapshot?: () => Promise<RetryQueueDualSourceRawSnapshot>;
}

type UntrustedBundle = Omit<
  RetryQueueDualSourceHoldBundle,
  'contentDigest' | 'bundleDigest'
>;

interface SourceClassification {
  ownerRows: unknown[];
  foreignCount: number;
  unknownCount: number;
}

interface EncodeBudget {
  nodes: number;
  stringBytes: number;
  visited: WeakSet<object>;
}

interface DecodeBudget {
  nodes: number;
  stringBytes: number;
}

function rejectHold(code: RetryQueueDualSourceHoldErrorCode): never {
  throw new RetryQueueDualSourceHoldError(code);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function requireOwner(ownerUserId: unknown): string {
  if (typeof ownerUserId !== 'string' || ownerUserId.length === 0 || ownerUserId.trim() !== ownerUserId) {
    rejectHold('invalid-owner');
  }
  return ownerUserId;
}

function requireOwnerFenceIdentity(
  fence: RetryQueueDualSourceHoldOwnerFenceIdentity,
): RetryQueueDualSourceHoldOwnerFenceIdentity {
  const ownerUserId = requireOwner(fence.ownerUserId);
  if (typeof fence.authIdentityFence !== 'string' || fence.authIdentityFence.trim().length === 0
    || !Number.isSafeInteger(fence.epoch) || fence.epoch <= 0) {
    rejectHold('invalid-owner-fence');
  }
  return Object.freeze({
    ownerUserId,
    authIdentityFence: fence.authIdentityFence,
    epoch: fence.epoch,
  });
}

export function createRetryQueueDualSourceHoldOwnerFence(
  input: RetryQueueDualSourceHoldOwnerFence,
): RetryQueueDualSourceHoldOwnerFence {
  const identity = requireOwnerFenceIdentity(input);
  if (typeof input.verify !== 'function') rejectHold('invalid-owner-fence');
  return Object.freeze({
    ...identity,
    verify: input.verify,
  });
}

export function assertOwnerFence(fence: RetryQueueDualSourceHoldOwnerFence): void {
  if (!Object.isFrozen(fence)) rejectHold('invalid-owner-fence');
  const captured = requireOwnerFenceIdentity(fence);
  if (!Object.isFrozen(captured)) rejectHold('invalid-owner-fence');
  let valid = false;
  try {
    valid = fence.verify(captured) === true;
  } catch {
    valid = false;
  }
  if (!valid) throw new RetryQueueDualSourceHoldError('owner-fence-changed');
}

function resolveClientId(clientId: string | undefined): string {
  const value = clientId ?? globalThis.crypto?.randomUUID?.();
  if (typeof value !== 'string' || !isValidUUID(value)) rejectHold('invalid-client-id');
  return value;
}

function resolveCapturedAt(capturedAt: string | undefined): string {
  const value = capturedAt ?? new Date().toISOString();
  if (!Number.isFinite(Date.parse(value))) rejectHold('invalid-captured-at');
  return value;
}

function createEncodeBudget(): EncodeBudget {
  return { nodes: 0, stringBytes: 0, visited: new WeakSet<object>() };
}

function addEncodeStringBytes(value: string, budget: EncodeBudget): void {
  const bytes = boundedRetryQueueDualSourceUtf8ByteLength(value, MAX_VALUE_STRING_BYTES - budget.stringBytes);
  if (bytes === null) rejectHold('source-too-large');
  budget.stringBytes += bytes;
}

function addDecodeStringBytes(value: string, budget: DecodeBudget): void {
  const bytes = boundedRetryQueueDualSourceUtf8ByteLength(value, MAX_VALUE_STRING_BYTES - budget.stringBytes);
  if (bytes === null) rejectHold('decode-budget-exceeded');
  budget.stringBytes += bytes;
}

function encodeRetryQueueValue(value: unknown, depth: number, budget: EncodeBudget): unknown {
  if (depth > MAX_VALUE_DEPTH) rejectHold('source-too-large');
  budget.nodes += 1;
  if (budget.nodes > MAX_VALUE_NODES) rejectHold('source-too-large');

  if (value === null) return ['null'];
  if (value === undefined) return ['undefined'];
  if (typeof value === 'boolean') return ['boolean', value];
  if (typeof value === 'string') {
    addEncodeStringBytes(value, budget);
    return ['string', value];
  }
  if (typeof value === 'number') {
    if (Number.isNaN(value)) return ['nan'];
    if (value === Number.POSITIVE_INFINITY) return ['infinity'];
    if (value === Number.NEGATIVE_INFINITY) return ['negative-infinity'];
    if (Object.is(value, -0)) return ['negative-zero'];
    return ['number', value];
  }
  if (typeof value === 'bigint') {
    const decimal = value.toString();
    addEncodeStringBytes(decimal, budget);
    return ['bigint', decimal];
  }
  if (typeof value !== 'object') rejectHold('unsupported-source-value');

  if (budget.visited.has(value)) rejectHold('unsupported-source-value');
  if (Object.prototype.toString.call(value) === '[object Date]') {
    const time = (value as Date).getTime();
    return ['date', Number.isFinite(time) ? time : null];
  }
  if (value instanceof Map) {
    budget.visited.add(value);
    return encodeMapValue(value, depth, budget);
  }
  if (value instanceof Set) {
    budget.visited.add(value);
    return encodeSetValue(value, depth, budget);
  }
  budget.visited.add(value);
  if (Array.isArray(value)) return encodeArrayValue(value, depth, budget);
  return encodeObjectValue(value, depth, budget);
}

function encodeMapValue(value: Map<unknown, unknown>, depth: number, budget: EncodeBudget): unknown {
  if (Object.getOwnPropertySymbols(value).length > 0 || Object.getOwnPropertyNames(value).length > 0) {
    rejectHold('unsupported-source-value');
  }
  if (value.size > MAX_ARRAY_LENGTH || value.size > MAX_VALUE_NODES) rejectHold('source-too-large');
  const entries: unknown[] = [];
  for (const [key, entryValue] of value) {
    entries.push([
      encodeRetryQueueValue(key, depth + 1, budget),
      encodeRetryQueueValue(entryValue, depth + 1, budget),
    ]);
  }
  return ['map', entries];
}

function encodeSetValue(value: Set<unknown>, depth: number, budget: EncodeBudget): unknown {
  if (Object.getOwnPropertySymbols(value).length > 0 || Object.getOwnPropertyNames(value).length > 0) {
    rejectHold('unsupported-source-value');
  }
  if (value.size > MAX_ARRAY_LENGTH || value.size > MAX_VALUE_NODES) rejectHold('source-too-large');
  const entries: unknown[] = [];
  for (const entryValue of value) {
    entries.push(encodeRetryQueueValue(entryValue, depth + 1, budget));
  }
  return ['set', entries];
}

function encodeArrayValue(value: unknown[], depth: number, budget: EncodeBudget): unknown {
  if (value.length > MAX_ARRAY_LENGTH) rejectHold('source-too-large');
  if (Object.getOwnPropertySymbols(value).length > 0) rejectHold('unsupported-source-value');
  const ownKeys = Object.keys(value);
  if (Object.getOwnPropertyNames(value).length !== ownKeys.length + 1) {
    rejectHold('unsupported-source-value');
  }
  for (const key of ownKeys) {
    const index = Number(key);
    if (!Number.isInteger(index) || index < 0 || index >= value.length || String(index) !== key) {
      rejectHold('unsupported-source-value');
    }
  }
  const items: unknown[] = [];
  for (let index = 0; index < value.length; index += 1) {
    const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
    if (!descriptor) items.push(['hole']);
    else if (!('value' in descriptor) || !descriptor.enumerable) rejectHold('unsupported-source-value');
    else items.push(encodeRetryQueueValue(descriptor.value, depth + 1, budget));
  }
  return ['array', items];
}

function encodeObjectValue(value: object, depth: number, budget: EncodeBudget): unknown {
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) rejectHold('unsupported-source-value');
  if (Object.getOwnPropertySymbols(value).length > 0) rejectHold('unsupported-source-value');
  const keys = Object.keys(value);
  if (Object.getOwnPropertyNames(value).length !== keys.length) rejectHold('unsupported-source-value');
  const entries: Array<[string, unknown]> = [];
  for (const key of keys) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || !('value' in descriptor) || !descriptor.enumerable) {
      rejectHold('unsupported-source-value');
    }
    addEncodeStringBytes(key, budget);
    entries.push([key, encodeRetryQueueValue(descriptor.value, depth + 1, budget)]);
  }
  return ['object', entries];
}

function encodeOwnerRows(rows: unknown[]): { rawJson: string; byteLength: number } {
  if (rows.length > MAX_SOURCE_ITEMS) rejectHold('source-too-large');
  const budget = createEncodeBudget();
  const encodedRows: unknown[] = [];
  for (const row of rows) {
    budget.visited = new WeakSet<object>();
    encodedRows.push(encodeRetryQueueValue(row, 0, budget));
  }
  const rawJson = JSON.stringify(encodedRows);
  const byteLength = boundedRetryQueueDualSourceUtf8ByteLength(rawJson, MAX_ENCODED_SOURCE_BYTES);
  if (byteLength === null) rejectHold('source-too-large');
  return { rawJson, byteLength };
}

export function encodeRetryQueueStructuredRawRows(
  rows: unknown[],
): RetryQueueStructuredRawRowsEncoding {
  if (!Array.isArray(rows)) rejectHold('unsupported-source-value');
  const encoded = encodeOwnerRows(rows);
  return {
    encoding: RETRY_QUEUE_STRUCTURED_RAW_ENCODING,
    itemCount: rows.length,
    byteLength: encoded.byteLength,
    rawJson: encoded.rawJson,
  };
}

function decodeOwnerRows(rawJson: string): unknown[] {
  if (boundedRetryQueueDualSourceUtf8ByteLength(rawJson, MAX_ENCODED_SOURCE_BYTES) === null) {
    rejectHold('decode-budget-exceeded');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    rejectHold('invalid-bundle');
  }
  if (!Array.isArray(parsed) || parsed.length > MAX_SOURCE_ITEMS) rejectHold('invalid-bundle');
  const budget: DecodeBudget = { nodes: 0, stringBytes: 0 };
  return parsed.map(node => decodeRetryQueueValue(node, 0, budget));
}

export function decodeRetryQueueStructuredRawRows(rawJson: string): unknown[] {
  if (typeof rawJson !== 'string') rejectHold('invalid-bundle');
  return decodeOwnerRows(rawJson);
}

function decodeRetryQueueValue(value: unknown, depth: number, budget: DecodeBudget): unknown {
  if (depth > MAX_VALUE_DEPTH) rejectHold('decode-budget-exceeded');
  budget.nodes += 1;
  if (budget.nodes > MAX_VALUE_NODES) rejectHold('decode-budget-exceeded');
  if (!Array.isArray(value) || value.length === 0 || typeof value[0] !== 'string') {
    rejectHold('invalid-bundle');
  }
  const tag = value[0];
  if (tag === 'object') return decodeObjectValue(value, depth, budget);
  if (tag === 'array') return decodeArrayValue(value, depth, budget);
  if (tag === 'map') return decodeMapValue(value, depth, budget);
  if (tag === 'set') return decodeSetValue(value, depth, budget);
  return decodeScalarValue(tag, value, budget);
}

function decodeScalarValue(tag: string, value: unknown[], budget: DecodeBudget): unknown {
  switch (tag) {
    case 'null':
      if (value.length !== 1) rejectHold('invalid-bundle');
      return null;
    case 'undefined':
      if (value.length !== 1) rejectHold('invalid-bundle');
      return undefined;
    case 'boolean':
      if (value.length !== 2 || typeof value[1] !== 'boolean') rejectHold('invalid-bundle');
      return value[1];
    case 'string':
      if (value.length !== 2 || typeof value[1] !== 'string') rejectHold('invalid-bundle');
      addDecodeStringBytes(value[1], budget);
      return value[1];
    case 'number':
      if (value.length !== 2 || typeof value[1] !== 'number' || !Number.isFinite(value[1])) {
        rejectHold('invalid-bundle');
      }
      return value[1];
    case 'negative-zero':
      if (value.length !== 1) rejectHold('invalid-bundle');
      return -0;
    case 'nan':
      if (value.length !== 1) rejectHold('invalid-bundle');
      return Number.NaN;
    case 'infinity':
      if (value.length !== 1) rejectHold('invalid-bundle');
      return Number.POSITIVE_INFINITY;
    case 'negative-infinity':
      if (value.length !== 1) rejectHold('invalid-bundle');
      return Number.NEGATIVE_INFINITY;
    case 'bigint':
      return decodeBigIntValue(value, budget);
    case 'date':
      return decodeDateValue(value);
    default:
      return rejectHold('invalid-bundle');
  }
}

function decodeBigIntValue(value: unknown[], budget: DecodeBudget): bigint {
  if (value.length !== 2 || typeof value[1] !== 'string') rejectHold('invalid-bundle');
  addDecodeStringBytes(value[1], budget);
  if (!/^-?\d+$/.test(value[1])) rejectHold('invalid-bundle');
  return BigInt(value[1]);
}

function decodeDateValue(value: unknown[]): Date {
  if (value.length !== 2 || (value[1] !== null
    && (typeof value[1] !== 'number' || !Number.isFinite(value[1])))) {
    rejectHold('invalid-bundle');
  }
  return new Date(value[1] === null ? Number.NaN : value[1]);
}

function decodeArrayValue(value: unknown[], depth: number, budget: DecodeBudget): unknown[] {
  if (value.length !== 2 || !Array.isArray(value[1])) rejectHold('invalid-bundle');
  if (value[1].length > MAX_ARRAY_LENGTH) rejectHold('decode-budget-exceeded');
  const result = new Array<unknown>(value[1].length);
  for (let index = 0; index < value[1].length; index += 1) {
    const item = value[1][index];
    if (Array.isArray(item) && item.length === 1 && item[0] === 'hole') continue;
    result[index] = decodeRetryQueueValue(item, depth + 1, budget);
  }
  return result;
}

function decodeMapValue(value: unknown[], depth: number, budget: DecodeBudget): Map<unknown, unknown> {
  if (value.length !== 2 || !Array.isArray(value[1])) rejectHold('invalid-bundle');
  if (value[1].length > MAX_VALUE_NODES) rejectHold('decode-budget-exceeded');
  const result = new Map<unknown, unknown>();
  for (const entry of value[1]) {
    if (!Array.isArray(entry) || entry.length !== 2) rejectHold('invalid-bundle');
    const key = decodeRetryQueueValue(entry[0], depth + 1, budget);
    const entryValue = decodeRetryQueueValue(entry[1], depth + 1, budget);
    result.set(key, entryValue);
  }
  return result;
}

function decodeSetValue(value: unknown[], depth: number, budget: DecodeBudget): Set<unknown> {
  if (value.length !== 2 || !Array.isArray(value[1])) rejectHold('invalid-bundle');
  if (value[1].length > MAX_VALUE_NODES) rejectHold('decode-budget-exceeded');
  const result = new Set<unknown>();
  for (const entry of value[1]) {
    result.add(decodeRetryQueueValue(entry, depth + 1, budget));
  }
  return result;
}

function decodeObjectValue(value: unknown[], depth: number, budget: DecodeBudget): Record<string, unknown> {
  if (value.length !== 2 || !Array.isArray(value[1])) rejectHold('invalid-bundle');
  if (value[1].length > MAX_VALUE_NODES) rejectHold('decode-budget-exceeded');
  const result: Record<string, unknown> = {};
  const keys = new Set<string>();
  for (const entry of value[1]) {
    if (!Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== 'string') {
      rejectHold('invalid-bundle');
    }
    const key = entry[0];
    if (keys.has(key)) rejectHold('invalid-bundle');
    keys.add(key);
    addDecodeStringBytes(key, budget);
    Object.defineProperty(result, key, {
      value: decodeRetryQueueValue(entry[1], depth + 1, budget),
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return result;
}

function classifySourceRows(rows: unknown[], ownerUserId: string): SourceClassification {
  const ownerRows: unknown[] = [];
  let foreignCount = 0;
  let unknownCount = 0;
  for (const row of rows) {
    if (!isRecord(row)) {
      unknownCount += 1;
      continue;
    }
    const ownerKind = resolveRowOwnerWithoutGetters(row, ownerUserId);
    if (ownerKind === 'owner') ownerRows.push(row);
    else if (ownerKind === 'foreign') foreignCount += 1;
    else unknownCount += 1;
  }
  return { ownerRows, foreignCount, unknownCount };
}

function resolveRowOwnerWithoutGetters(
  row: Record<string, unknown>,
  ownerUserId: string,
): 'owner' | 'foreign' | 'unknown' {
  const descriptor = Object.getOwnPropertyDescriptor(row, 'sourceUserId');
  if (!descriptor || !('value' in descriptor) || !descriptor.enumerable) return 'unknown';
  return resolveRetryQueueRowOwner(descriptor.value, ownerUserId);
}

function parseLocalStorageRows(rawValue: string, ownerUserId: string): SourceClassification {
  if (boundedRetryQueueDualSourceUtf8ByteLength(rawValue, MAX_VALUE_STRING_BYTES) === null) {
    rejectHold('source-too-large');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawValue);
  } catch {
    rejectHold('local-storage-unparseable');
  }
  if (!isRecord(parsed) || parsed['version'] !== 1 || !Array.isArray(parsed['items'])) {
    rejectHold('local-storage-unparseable');
  }
  if (parsed['items'].length > MAX_SOURCE_ITEMS) rejectHold('source-too-large');
  return classifySourceRows(parsed['items'], ownerUserId);
}

function ownerItemsForMetrics(rows: unknown[], ownerUserId: string): Record<string, unknown>[] {
  return rows.map(row => {
    if (!isRecord(row) || resolveRetryQueueRowOwner(row['sourceUserId'], ownerUserId) !== 'owner') {
      rejectHold('invalid-bundle');
    }
    return row;
  });
}

function queueMap(rows: Record<string, unknown>[]): Map<string, Record<string, unknown>> {
  const map = new Map<string, Record<string, unknown>>();
  const duplicates = new Set<string>();
  for (const row of rows) {
    const id = row['id'];
    if (typeof id !== 'string' || id.length === 0) continue;
    if (map.has(id)) duplicates.add(id);
    else map.set(id, row);
  }
  for (const duplicate of duplicates) map.delete(duplicate);
  return map;
}

function valuesEqual(left: unknown, right: unknown): boolean {
  try {
    return JSON.stringify(encodeRetryQueueValue(left, 0, createEncodeBudget()))
      === JSON.stringify(encodeRetryQueueValue(right, 0, createEncodeBudget()));
  } catch {
    return false;
  }
}

function computeOwnerMetrics(
  ownerUserId: string,
  indexedDbRows: unknown[],
  localStorageRows: unknown[],
): Pick<RetryQueueDualSourceHoldSummary,
  | 'sharedQueueIdCount'
  | 'sharedSameOperationIdCount'
  | 'sharedDifferentOperationIdCount'
  | 'sharedChangedTopLevelKeys'
  | 'indexedDbOnlyQueueIdCount'
  | 'localStorageOnlyQueueIdCount'> {
  const indexedDbMap = queueMap(ownerItemsForMetrics(indexedDbRows, ownerUserId));
  const localStorageMap = queueMap(ownerItemsForMetrics(localStorageRows, ownerUserId));
  let sharedQueueIdCount = 0;
  let sharedSameOperationIdCount = 0;
  const changedKeys = new Set<string>();
  for (const [id, indexedDbItem] of indexedDbMap) {
    const localStorageItem = localStorageMap.get(id);
    if (!localStorageItem) continue;
    sharedQueueIdCount += 1;
    const operationId = indexedDbItem['operationId'];
    if (typeof operationId === 'string' && operationId.length > 0
      && operationId === localStorageItem['operationId']) {
      sharedSameOperationIdCount += 1;
    }
    for (const key of new Set([...Object.keys(indexedDbItem), ...Object.keys(localStorageItem)])) {
      if (!valuesEqual(indexedDbItem[key], localStorageItem[key])) changedKeys.add(key);
    }
  }
  return {
    sharedQueueIdCount,
    sharedSameOperationIdCount,
    sharedDifferentOperationIdCount: sharedQueueIdCount - sharedSameOperationIdCount,
    sharedChangedTopLevelKeys: Array.from(changedKeys).sort().slice(0, MAX_CHANGED_TOP_LEVEL_KEYS),
    indexedDbOnlyQueueIdCount: Array.from(indexedDbMap.keys())
      .filter(id => !localStorageMap.has(id)).length,
    localStorageOnlyQueueIdCount: Array.from(localStorageMap.keys())
      .filter(id => !indexedDbMap.has(id)).length,
  };
}

async function sha256Text(domain: string, text: string): Promise<string> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) rejectHold('digest-unavailable');
  try {
    const bytes = new TextEncoder().encode(`${domain}\u0000${text}`);
    const digest = await subtle.digest('SHA-256', bytes);
    return `sha256:${Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('')}`;
  } catch {
    rejectHold('digest-unavailable');
  }
}

export async function digestRetryQueueStructuredRawRows(rawJson: string): Promise<string> {
  if (typeof rawJson !== 'string') rejectHold('invalid-bundle');
  return sha256Text('nanoflow-retry-queue-structured-memory-source-v1', rawJson);
}

function digestSourceRaw(source: 'indexedDb' | 'localStorage', rawJson: string): Promise<string> {
  return sha256Text(`nanoflow-retry-queue-dual-source-hold-source-v1:${source}`, rawJson);
}

function normalizedSource(source: RetryQueueDualSourceHoldSource): RetryQueueDualSourceHoldSource {
  return {
    status: source.status,
    encoding: source.encoding,
    itemCount: source.itemCount,
    byteLength: source.byteLength,
    rawJson: source.rawJson,
    rawDigest: source.rawDigest,
  };
}

function contentDigestPayload(
  bundle: Pick<RetryQueueDualSourceHoldBundle,
    | 'schemaVersion'
    | 'exportKind'
    | 'restorableTo'
    | 'selection'
    | 'ownerUserId'
    | 'coverage'
    | 'sources'>,
): string {
  return JSON.stringify({
    schemaVersion: bundle.schemaVersion,
    exportKind: bundle.exportKind,
    restorableTo: bundle.restorableTo,
    selection: bundle.selection,
    ownerUserId: bundle.ownerUserId,
    coverage: {
      complete: bundle.coverage.complete,
      ownerScopedPayloadsOnly: bundle.coverage.ownerScopedPayloadsOnly,
      bothSourcesCaptured: bundle.coverage.bothSourcesCaptured,
      indexedDbStatus: bundle.coverage.indexedDbStatus,
      localStorageStatus: bundle.coverage.localStorageStatus,
      quarantinedForeignItemCount: bundle.coverage.quarantinedForeignItemCount,
      quarantinedUnknownOwnerItemCount: bundle.coverage.quarantinedUnknownOwnerItemCount,
    },
    sources: {
      indexedDb: normalizedSource(bundle.sources.indexedDb),
      localStorage: normalizedSource(bundle.sources.localStorage),
    },
  });
}

async function computeContentDigest(
  bundle: Pick<RetryQueueDualSourceHoldBundle,
    | 'schemaVersion'
    | 'exportKind'
    | 'restorableTo'
    | 'selection'
    | 'ownerUserId'
    | 'coverage'
    | 'sources'>,
): Promise<string> {
  return sha256Text(
    'nanoflow-retry-queue-dual-source-hold-content-v1',
    contentDigestPayload(bundle),
  );
}

async function computeBundleDigest(
  bundle: Pick<RetryQueueDualSourceHoldBundle,
    | 'schemaVersion'
    | 'exportKind'
    | 'restorableTo'
    | 'selection'
    | 'contentDigest'
    | 'clientId'
    | 'capturedAt'>,
): Promise<string> {
  const payload = JSON.stringify({
    schemaVersion: bundle.schemaVersion,
    exportKind: bundle.exportKind,
    restorableTo: bundle.restorableTo,
    selection: bundle.selection,
    contentDigest: bundle.contentDigest,
    clientId: bundle.clientId,
    capturedAt: bundle.capturedAt,
  });
  return sha256Text('nanoflow-retry-queue-dual-source-hold-bundle-v1', payload);
}

function validateSnapshotSchema(snapshot: RetryQueueDualSourceRawSnapshot): void {
  if (!isRecord(snapshot) || snapshot.schemaVersion !== RETRY_QUEUE_DUAL_SOURCE_RAW_SNAPSHOT_SCHEMA_VERSION) {
    rejectHold('snapshot-schema-invalid');
  }
  const indexedDb = snapshot.indexedDb;
  const localStorageSnapshot = snapshot.localStorage;
  if (!isRecord(indexedDb) || !isRecord(localStorageSnapshot)) rejectHold('snapshot-schema-invalid');
  if (indexedDb.status === 'too-large' || localStorageSnapshot.status === 'too-large') {
    rejectHold('source-too-large');
  }
  if (indexedDb.status !== 'captured' && indexedDb.status !== 'missing') {
    rejectHold('snapshot-incomplete');
  }
  if (localStorageSnapshot.status !== 'captured' && localStorageSnapshot.status !== 'missing') {
    rejectHold('snapshot-incomplete');
  }
  if (!Array.isArray(indexedDb.rows)) rejectHold('snapshot-schema-invalid');
  if (indexedDb.status === 'captured' && indexedDb.rows.length > MAX_SOURCE_ITEMS) {
    rejectHold('source-too-large');
  }
  if (indexedDb.status === 'missing' && indexedDb.rows.length !== 0) rejectHold('snapshot-schema-invalid');
  if (localStorageSnapshot.status === 'captured' && typeof localStorageSnapshot.rawValue !== 'string') {
    rejectHold('snapshot-schema-invalid');
  }
  if (localStorageSnapshot.status === 'missing' && localStorageSnapshot.rawValue !== null) {
    rejectHold('snapshot-schema-invalid');
  }
}

export async function buildRetryQueueDualSourceHoldBundle(
  input: RetryQueueDualSourceHoldBundleInput,
): Promise<RetryQueueDualSourceHoldBundle> {
  const ownerUserId = requireOwner(input.ownerUserId);
  const clientId = resolveClientId(input.clientId);
  const capturedAt = resolveCapturedAt(input.capturedAt);
  validateSnapshotSchema(input.snapshot);

  const indexedDbSnapshot = input.snapshot.indexedDb;
  const localStorageSnapshot = input.snapshot.localStorage;
  const indexedDbStatus = indexedDbSnapshot.status as RetryQueueDualSourceHoldSourceStatus;
  const localStorageStatus = localStorageSnapshot.status as RetryQueueDualSourceHoldSourceStatus;
  const indexedDbClassification = indexedDbStatus === 'captured'
    ? classifySourceRows(indexedDbSnapshot.rows, ownerUserId)
    : { ownerRows: [], foreignCount: 0, unknownCount: 0 };
  const localStorageClassification = localStorageStatus === 'captured'
    ? parseLocalStorageRows(localStorageSnapshot.rawValue as string, ownerUserId)
    : { ownerRows: [], foreignCount: 0, unknownCount: 0 };
  const indexedDbEncoding = encodeOwnerRows(indexedDbClassification.ownerRows);
  const localStorageEncoding = encodeOwnerRows(localStorageClassification.ownerRows);
  const [indexedDbRawDigest, localStorageRawDigest] = await Promise.all([
    indexedDbStatus === 'captured'
      ? digestSourceRaw('indexedDb', indexedDbEncoding.rawJson)
      : Promise.resolve(null),
    localStorageStatus === 'captured'
      ? digestSourceRaw('localStorage', localStorageEncoding.rawJson)
      : Promise.resolve(null),
  ]);
  const untrusted: UntrustedBundle = {
    schemaVersion: RETRY_QUEUE_DUAL_SOURCE_HOLD_BUNDLE_SCHEMA_VERSION,
    exportKind: RETRY_QUEUE_DUAL_SOURCE_HOLD_BUNDLE_KIND,
    restorableTo: 'hold-only',
    selection: 'none',
    clientId,
    capturedAt,
    ownerUserId,
    coverage: {
      complete: true,
      ownerScopedPayloadsOnly: true,
      bothSourcesCaptured: indexedDbStatus === 'captured' && localStorageStatus === 'captured',
      indexedDbStatus,
      localStorageStatus,
      quarantinedForeignItemCount: indexedDbClassification.foreignCount
        + localStorageClassification.foreignCount,
      quarantinedUnknownOwnerItemCount: indexedDbClassification.unknownCount
        + localStorageClassification.unknownCount,
    },
    sources: {
      indexedDb: {
        status: indexedDbStatus,
        encoding: 'lossless-tagged-json-v1',
        itemCount: indexedDbClassification.ownerRows.length,
        byteLength: indexedDbStatus === 'captured' ? indexedDbEncoding.byteLength : null,
        rawJson: indexedDbEncoding.rawJson,
        rawDigest: indexedDbRawDigest,
      },
      localStorage: {
        status: localStorageStatus,
        encoding: 'lossless-tagged-json-v1',
        itemCount: localStorageClassification.ownerRows.length,
        byteLength: localStorageStatus === 'captured' ? localStorageEncoding.byteLength : null,
        rawJson: localStorageEncoding.rawJson,
        rawDigest: localStorageRawDigest,
      },
    },
  };
  const contentDigest = await computeContentDigest(untrusted);
  const bundleDigest = await computeBundleDigest({ ...untrusted, contentDigest });
  return { ...untrusted, contentDigest, bundleDigest };
}

export async function captureRetryQueueDualSourceHoldBundle(
  fence: RetryQueueDualSourceHoldOwnerFence,
  options: CaptureRetryQueueDualSourceHoldBundleOptions = {},
): Promise<RetryQueueDualSourceHoldBundle> {
  assertOwnerFence(fence);
  const reader = options.readSnapshot ?? readRetryQueueDualSourceRawSnapshot;
  const snapshot = await reader();
  assertOwnerFence(fence);
  const bundle = await buildRetryQueueDualSourceHoldBundle({
    ownerUserId: fence.ownerUserId,
    snapshot,
    clientId: options.clientId,
    capturedAt: options.capturedAt,
  });
  assertOwnerFence(fence);
  return bundle;
}

export function serializeRetryQueueDualSourceHoldBundle(
  bundle: RetryQueueDualSourceHoldBundle,
): string {
  return JSON.stringify(bundle, null, 2);
}

function requireExactKeys(value: Record<string, unknown>, expected: readonly string[]): void {
  if (Object.keys(value).length !== expected.length
    || expected.some(key => !Object.prototype.hasOwnProperty.call(value, key))) {
    rejectHold('invalid-bundle');
  }
}

function requireSafeCount(value: unknown): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) rejectHold('invalid-bundle');
  return value as number;
}

function validateSourceShape(
  source: unknown,
  expectedStatus: RetryQueueDualSourceHoldSourceStatus,
): RetryQueueDualSourceHoldSource {
  if (!isRecord(source)) rejectHold('invalid-bundle');
  requireExactKeys(source, ['status', 'encoding', 'itemCount', 'byteLength', 'rawJson', 'rawDigest']);
  if (source['status'] !== expectedStatus
    || source['encoding'] !== 'lossless-tagged-json-v1'
    || typeof source['rawJson'] !== 'string'
    || (source['rawDigest'] !== null
      && (typeof source['rawDigest'] !== 'string' || !SHA256_PATTERN.test(source['rawDigest'])))) {
    rejectHold('invalid-bundle');
  }
  const itemCount = requireSafeCount(source['itemCount']);
  if (source['byteLength'] !== null) requireSafeCount(source['byteLength']);
  if (expectedStatus === 'missing') {
    if (source['rawJson'] !== '[]' || itemCount !== 0
      || source['byteLength'] !== null || source['rawDigest'] !== null) {
      rejectHold('invalid-bundle');
    }
  } else if (source['byteLength'] === null || source['rawDigest'] === null) {
    rejectHold('invalid-bundle');
  }
  return {
    status: expectedStatus,
    encoding: 'lossless-tagged-json-v1',
    itemCount,
    byteLength: source['byteLength'] as number | null,
    rawJson: source['rawJson'],
    rawDigest: source['rawDigest'] as string | null,
  };
}

async function decodeSourceOwnerRows(
  source: RetryQueueDualSourceHoldSource,
  sourceName: 'indexedDb' | 'localStorage',
  ownerUserId: string,
): Promise<unknown[]> {
  if (source.status === 'missing') return [];
  const byteLength = boundedRetryQueueDualSourceUtf8ByteLength(source.rawJson, MAX_ENCODED_SOURCE_BYTES);
  if (byteLength === null) rejectHold('decode-budget-exceeded');
  const actualDigest = await digestSourceRaw(sourceName, source.rawJson);
  if (actualDigest !== source.rawDigest) rejectHold('digest-mismatch');
  const rows = decodeOwnerRows(source.rawJson);
  const canonical = encodeOwnerRows(rows);
  if (canonical.rawJson !== source.rawJson) rejectHold('non-canonical-bundle');
  if (canonical.byteLength !== source.byteLength || rows.length !== source.itemCount) {
    rejectHold('invalid-bundle');
  }
  ownerItemsForMetrics(rows, ownerUserId);
  return rows;
}

function validateCoverage(coverage: unknown): RetryQueueDualSourceHoldCoverage {
  if (!isRecord(coverage)) rejectHold('invalid-bundle');
  requireExactKeys(coverage, [
    'complete',
    'ownerScopedPayloadsOnly',
    'bothSourcesCaptured',
    'indexedDbStatus',
    'localStorageStatus',
    'quarantinedForeignItemCount',
    'quarantinedUnknownOwnerItemCount',
  ]);
  if (coverage['complete'] !== true || coverage['ownerScopedPayloadsOnly'] !== true
    || typeof coverage['bothSourcesCaptured'] !== 'boolean'
    || (coverage['indexedDbStatus'] !== 'captured' && coverage['indexedDbStatus'] !== 'missing')
    || (coverage['localStorageStatus'] !== 'captured' && coverage['localStorageStatus'] !== 'missing')) {
    rejectHold('invalid-bundle');
  }
  return {
    complete: true,
    ownerScopedPayloadsOnly: true,
    bothSourcesCaptured: coverage['bothSourcesCaptured'],
    indexedDbStatus: coverage['indexedDbStatus'] as RetryQueueDualSourceHoldSourceStatus,
    localStorageStatus: coverage['localStorageStatus'] as RetryQueueDualSourceHoldSourceStatus,
    quarantinedForeignItemCount: requireSafeCount(coverage['quarantinedForeignItemCount']),
    quarantinedUnknownOwnerItemCount: requireSafeCount(coverage['quarantinedUnknownOwnerItemCount']),
  };
}

export async function decodeRetryQueueDualSourceHoldBundle(
  input: string | unknown,
): Promise<RetryQueueDualSourceDecodedHoldBundle> {
  let candidate: unknown = input;
  if (typeof input === 'string') {
    if (boundedRetryQueueDualSourceUtf8ByteLength(
      input,
      RETRY_QUEUE_DUAL_SOURCE_HOLD_BUNDLE_MAX_TEXT_BYTES,
    ) === null) {
      rejectHold('bundle-too-large');
    }
    try {
      candidate = JSON.parse(input);
    } catch {
      rejectHold('invalid-bundle');
    }
  }
  if (!isRecord(candidate)) rejectHold('invalid-bundle');
  requireExactKeys(candidate, [
    'schemaVersion',
    'exportKind',
    'restorableTo',
    'selection',
    'contentDigest',
    'bundleDigest',
    'clientId',
    'capturedAt',
    'ownerUserId',
    'coverage',
    'sources',
  ]);
  if (candidate['schemaVersion'] !== RETRY_QUEUE_DUAL_SOURCE_HOLD_BUNDLE_SCHEMA_VERSION
    || candidate['exportKind'] !== RETRY_QUEUE_DUAL_SOURCE_HOLD_BUNDLE_KIND
    || candidate['restorableTo'] !== 'hold-only'
    || candidate['selection'] !== 'none'
    || typeof candidate['contentDigest'] !== 'string'
    || !SHA256_PATTERN.test(candidate['contentDigest'])
    || typeof candidate['bundleDigest'] !== 'string'
    || !SHA256_PATTERN.test(candidate['bundleDigest'])
    || typeof candidate['clientId'] !== 'string'
    || !isValidUUID(candidate['clientId'])
    || typeof candidate['capturedAt'] !== 'string'
    || !Number.isFinite(Date.parse(candidate['capturedAt']))
    || typeof candidate['ownerUserId'] !== 'string'
    || candidate['ownerUserId'].trim() !== candidate['ownerUserId']
    || candidate['ownerUserId'].length === 0) {
    rejectHold('invalid-bundle');
  }
  if (!isRecord(candidate['sources'])) rejectHold('invalid-bundle');
  requireExactKeys(candidate['sources'], ['indexedDb', 'localStorage']);
  const ownerUserId = candidate['ownerUserId'] as string;
  const coverage = validateCoverage(candidate['coverage']);
  const indexedDbSource = validateSourceShape(candidate['sources']['indexedDb'], coverage.indexedDbStatus);
  const localStorageSource = validateSourceShape(candidate['sources']['localStorage'], coverage.localStorageStatus);
  if (coverage.bothSourcesCaptured
    !== (indexedDbSource.status === 'captured' && localStorageSource.status === 'captured')) {
    rejectHold('invalid-bundle');
  }
  const [indexedDbRows, localStorageRows] = await Promise.all([
    decodeSourceOwnerRows(indexedDbSource, 'indexedDb', ownerUserId),
    decodeSourceOwnerRows(localStorageSource, 'localStorage', ownerUserId),
  ]);
  const metrics = computeOwnerMetrics(ownerUserId, indexedDbRows, localStorageRows);
  const bundle: RetryQueueDualSourceHoldBundle = {
    schemaVersion: RETRY_QUEUE_DUAL_SOURCE_HOLD_BUNDLE_SCHEMA_VERSION,
    exportKind: RETRY_QUEUE_DUAL_SOURCE_HOLD_BUNDLE_KIND,
    restorableTo: 'hold-only',
    selection: 'none',
    contentDigest: candidate['contentDigest'] as string,
    bundleDigest: candidate['bundleDigest'] as string,
    clientId: candidate['clientId'] as string,
    capturedAt: candidate['capturedAt'] as string,
    ownerUserId,
    coverage,
    sources: {
      indexedDb: indexedDbSource,
      localStorage: localStorageSource,
    },
  };
  if (await computeContentDigest(bundle) !== bundle.contentDigest) rejectHold('digest-mismatch');
  if (await computeBundleDigest(bundle) !== bundle.bundleDigest) rejectHold('digest-mismatch');
  return {
    bundle,
    summary: {
      ownerUserId,
      contentDigest: bundle.contentDigest,
      bundleDigest: bundle.bundleDigest,
      restorableTo: bundle.restorableTo,
      state: 'held',
      complete: bundle.coverage.complete,
      bothSourcesCaptured: bundle.coverage.bothSourcesCaptured,
      indexedDbItemCount: indexedDbRows.length,
      localStorageItemCount: localStorageRows.length,
      sharedQueueIdCount: metrics.sharedQueueIdCount,
      sharedSameOperationIdCount: metrics.sharedSameOperationIdCount,
      sharedDifferentOperationIdCount: metrics.sharedDifferentOperationIdCount,
      sharedChangedTopLevelKeys: metrics.sharedChangedTopLevelKeys,
      indexedDbOnlyQueueIdCount: metrics.indexedDbOnlyQueueIdCount,
      localStorageOnlyQueueIdCount: metrics.localStorageOnlyQueueIdCount,
      quarantinedForeignItemCount: coverage.quarantinedForeignItemCount,
      quarantinedUnknownOwnerItemCount: coverage.quarantinedUnknownOwnerItemCount,
    },
    sources: {
      indexedDbRows,
      localStorageRows,
    },
  };
}

export async function summarizeRetryQueueDualSourceHoldBundle(
  bundle: RetryQueueDualSourceHoldBundle,
): Promise<RetryQueueDualSourceHoldSummary> {
  return (await decodeRetryQueueDualSourceHoldBundle(bundle)).summary;
}
