import type { QueuedAction, QueueBackupPersonalRestoreCommand, QueueBackupPersonalRestoreReceipt,
  QueueBackupPersonalRestoreResult, QueueBackupPersonalRestoreTransition } from './action-queue.types';

const SHA256_PATTERN = /^sha256:[a-f0-9]{64}$/;

function isSha256Digest(value: unknown): value is string { return typeof value === 'string' && SHA256_PATTERN.test(value); }
export type CanonicalValueMode = 'json' | 'persisted';

export interface CanonicalValueBudget {
  readonly maxDepth: number;
  readonly maxNodes: number;
  readonly maxBytes: number;
}

/**
 * Hard bounds shared by both canonicalizers. The byte ceiling reuses the same 64 MiB
 * payload ceiling the offline-snapshot/export path already accepts, so a legitimate large
 * project is not rejected by identity work. Depth still fits a maximum-depth task tree
 * (2 x FLOATING_TREE_CONFIG.MAX_SUBTREE_DEPTH = 200 nested object/array levels plus the
 * action payload envelope). The node ceiling is sized for multi-thousand-task payloads.
 */
export const CANONICAL_VALUE_BUDGET: CanonicalValueBudget = Object.freeze({
  maxDepth: 256,
  maxNodes: 5_000_000,
  maxBytes: 64 * 1024 * 1024,
});

export type CanonicalValueRejection =
  | 'depth-budget'
  | 'node-budget'
  | 'byte-budget'
  | 'non-finite-number'
  | 'unsupported-type'
  | 'unsupported-object'
  | 'sparse-array'
  | 'accessor'
  | 'symbol-key'
  | 'cyclic';

/**
 * Fail-closed identity rejection. Extends TypeError so every caller that already treats a
 * type failure as "cannot prove identity" keeps that behaviour, while the detail fields
 * keep the original payload diagnosable (the value itself is never mutated).
 */
export class CanonicalValueError extends TypeError {
  constructor(
    readonly mode: CanonicalValueMode,
    readonly rejection: CanonicalValueRejection,
    readonly detail: Readonly<{
      depth?: number;
      label?: string;
      nodes?: number;
      bytes?: number;
      valueType?: string;
    }> = {},
  ) {
    super(`Canonical ${mode} value rejected (${rejection})`
      + `${detail.depth === undefined ? '' : ` at depth ${detail.depth}`}`
      + `${detail.label === undefined ? '' : ` under ${detail.label}`}`
      + `${detail.valueType === undefined ? '' : ` for ${detail.valueType}`}`);
    this.name = 'CanonicalValueError';
  }
}

function rejectSymbolKeys(
  candidate: object,
  mode: CanonicalValueMode,
  depth: number,
  label: string,
): void {
  if (Object.getOwnPropertySymbols(candidate).length > 0) {
    throw new CanonicalValueError(mode, 'symbol-key', { depth, label });
  }
}

function readDataProperty(
  record: object,
  key: string,
  mode: CanonicalValueMode,
  depth: number,
): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(record, key);
  if (!descriptor || !('value' in descriptor)) {
    throw new CanonicalValueError(mode, 'accessor', { depth, label: key });
  }
  return descriptor.value;
}

/**
 * A plain record's prototype chain is at most one level deep: a null prototype, this
 * realm's Object.prototype, or another realm's Object.prototype. Class instances, Map,
 * Set, typed arrays and boxed primitives sit deeper and must not be flattened to {}.
 */
function isPlainRecordObject(candidate: object): boolean {
  const prototype = Object.getPrototypeOf(candidate);
  return prototype === null || Object.getPrototypeOf(prototype) === null;
}

function utf8ByteLength(text: string): number {
  let bytes = 0;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff && index + 1 < text.length) {
      const next = text.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        index += 1;
        continue;
      }
      bytes += 3;
    } else bytes += 3;
  }
  return bytes;
}

const MAX_ARRAY_INDEX = 4_294_967_294;

/** Canonical array-index key per the JS own-key order: no leading zeros, <= 2^32 - 2. */
function toArrayIndex(key: string): number | null {
  if (key.length === 0 || key.length > 10) return null;
  const first = key.charCodeAt(0);
  if (first < 0x30 || first > 0x39) return null;
  if (key.length > 1 && first === 0x30) return null;
  let value = 0;
  for (let index = 0; index < key.length; index += 1) {
    const digit = key.charCodeAt(index) - 0x30;
    if (digit < 0 || digit > 9) return null;
    value = value * 10 + digit;
  }
  return value <= MAX_ARRAY_INDEX ? value : null;
}

/**
 * The legacy JSON canonicalizer rebuilt a plain object from lexicographic keys, and
 * JSON.stringify then enumerated integer-index keys first in numeric order. Reproduce
 * that exact order here; every other key keeps the legacy lexicographic order. Persisted
 * mode never had this split and keeps one lexicographic order.
 */
function orderedJsonRecordKeys(record: object): string[] {
  const indexKeys: Array<{ key: string; index: number }> = [];
  const otherKeys: string[] = [];
  for (const key of Object.keys(record)) {
    const index = toArrayIndex(key);
    if (index === null) otherKeys.push(key);
    else indexKeys.push({ key, index });
  }
  indexKeys.sort((left, right) => left.index - right.index);
  otherKeys.sort();
  return [...indexKeys.map(entry => entry.key), ...otherKeys];
}

type CanonicalFrame =
  | { readonly kind: 'value'; readonly value: unknown; readonly depth: number; readonly label: string }
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'leave'; readonly reference: object }
  | { readonly kind: 'array'; readonly array: readonly unknown[]; readonly index: number; readonly depth: number }
  | {
      readonly kind: 'record';
      readonly record: object;
      readonly keys: readonly string[];
      readonly index: number;
      readonly depth: number;
      readonly wrote: boolean;
    };

/**
 * Iterative, budgeted canonical encoder. It never recurses on the value tree: the frame
 * stack only grows with nesting depth, so a hostile deep payload fails on the explicit
 * depth budget instead of exhausting the call stack, and a wide payload never allocates
 * one frame per element.
 */
export function canonicalizeValueWithBudget(
  value: unknown,
  mode: CanonicalValueMode,
  budget: CanonicalValueBudget,
): string {
  const persisted = mode === 'persisted';
  const frames: CanonicalFrame[] = [{ kind: 'value', value, depth: 0, label: '$' }];
  const active = new Set<object>();
  const parts: string[] = [];
  let bytes = 0;
  let nodes = 0;
  const append = (text: string, depth?: number, label?: string): void => {
    bytes += utf8ByteLength(text);
    if (bytes > budget.maxBytes) {
      throw new CanonicalValueError(mode, 'byte-budget', { bytes, depth, label });
    }
    parts.push(text);
  };
  while (frames.length > 0) {
    const frame = frames.pop() as CanonicalFrame;
    if (frame.kind === 'text') {
      append(frame.text);
      continue;
    }
    if (frame.kind === 'leave') {
      active.delete(frame.reference);
      continue;
    }
    if (frame.kind === 'array') {
      const { array, index, depth } = frame;
      if (index > 0) append(',', depth, String(index));
      const descriptor = Object.getOwnPropertyDescriptor(array, String(index));
      if (!descriptor) throw new CanonicalValueError(mode, 'sparse-array', { depth, label: String(index) });
      if (!('value' in descriptor)) throw new CanonicalValueError(mode, 'accessor', { depth, label: String(index) });
      const nextIndex = index + 1;
      if (nextIndex < array.length) frames.push({ kind: 'array', array, index: nextIndex, depth });
      if (!persisted && descriptor.value === undefined) {
        append('null', depth, String(index));
      } else {
        frames.push({ kind: 'value', value: descriptor.value, depth: depth + 1, label: String(index) });
      }
      continue;
    }
    if (frame.kind === 'record') {
      const { record, keys, depth } = frame;
      let index = frame.index;
      let key = '';
      let propertyValue: unknown;
      while (index < keys.length) {
        key = keys[index] as string;
        propertyValue = readDataProperty(record, key, mode, depth);
        if (!persisted && propertyValue === undefined) {
          index += 1;
          continue;
        }
        break;
      }
      if (index >= keys.length) continue;
      if (frame.wrote) append(',', depth, key);
      append(`${JSON.stringify(key)}:`, depth, key);
      const nextIndex = index + 1;
      if (nextIndex < keys.length) {
        frames.push({ kind: 'record', record, keys, index: nextIndex, depth, wrote: true });
      }
      frames.push({ kind: 'value', value: propertyValue, depth: depth + 1, label: key });
      continue;
    }

    nodes += 1;
    if (nodes > budget.maxNodes) {
      throw new CanonicalValueError(mode, 'node-budget', { nodes, depth: frame.depth, label: frame.label });
    }
    const depth = frame.depth;
    if (depth > budget.maxDepth) {
      throw new CanonicalValueError(mode, 'depth-budget', { depth, label: frame.label });
    }
    const candidate = frame.value;
    if (candidate === null) {
      append('null', depth, frame.label);
      continue;
    }
    if (candidate === undefined) {
      if (persisted || depth === 0) {
        append('undefined', depth, frame.label);
        continue;
      }
      throw new CanonicalValueError(mode, 'unsupported-type', { depth, label: frame.label, valueType: 'undefined' });
    }
    const valueType = typeof candidate;
    if (valueType === 'boolean') {
      append(persisted ? `boolean:${candidate}` : String(candidate), depth, frame.label);
      continue;
    }
    if (valueType === 'number') {
      const numberValue = candidate as number;
      if (!Number.isFinite(numberValue)) {
        throw new CanonicalValueError(mode, 'non-finite-number', { depth, label: frame.label });
      }
      append(persisted
        ? `number:${Object.is(numberValue, -0) ? '-0' : numberValue}`
        : Object.is(numberValue, -0) ? '0' : String(numberValue), depth, frame.label);
      continue;
    }
    if (valueType === 'string') {
      const text = candidate as string;
      // A raw character cannot encode to fewer bytes than itself, so this rejects an
      // oversized string before JSON.stringify allocates its escaped copy.
      if (text.length + 2 > budget.maxBytes - bytes) {
        throw new CanonicalValueError(mode, 'byte-budget', { bytes: bytes + text.length + 2, depth, label: frame.label });
      }
      const encoded = JSON.stringify(text);
      append(persisted ? `string:${encoded}` : encoded, depth, frame.label);
      continue;
    }
    if (valueType !== 'object') {
      throw new CanonicalValueError(mode, 'unsupported-type', { depth, label: frame.label, valueType });
    }
    const reference = candidate as object;
    if (active.has(reference)) {
      throw new CanonicalValueError(mode, 'cyclic', { depth, label: frame.label });
    }
    active.add(reference);
    try {
      rejectSymbolKeys(reference, mode, depth, frame.label);
      if (Array.isArray(reference)) {
        append(persisted ? 'array:[' : '[', depth, frame.label);
        frames.push({ kind: 'leave', reference });
        frames.push({ kind: 'text', text: ']' });
        if (reference.length > 0) frames.push({ kind: 'array', array: reference, index: 0, depth });
        continue;
      }
      if (reference instanceof Date) {
        if (!persisted) {
          throw new CanonicalValueError(mode, 'unsupported-object', { depth, label: frame.label, valueType: 'Date' });
        }
        append(`date:${reference.toISOString()}`, depth, frame.label);
        active.delete(reference);
        continue;
      }
      if (!isPlainRecordObject(reference)) {
        throw new CanonicalValueError(mode, 'unsupported-object', {
          depth, label: frame.label, valueType: 'non-plain-object',
        });
      }
      const keys = persisted ? Object.keys(reference).sort() : orderedJsonRecordKeys(reference);
      append(persisted ? 'object:{' : '{', depth, frame.label);
      frames.push({ kind: 'leave', reference });
      frames.push({ kind: 'text', text: '}' });
      if (keys.length > 0) {
        frames.push({ kind: 'record', record: reference, keys, index: 0, depth, wrote: false });
      }
      continue;
    } catch (error) {
      active.delete(reference);
      throw error;
    }
  }
  return parts.join('');
}

export function buildActionQueuePayloadSignature(value: unknown): string {
  return canonicalizeValueWithBudget(value, 'json', CANONICAL_VALUE_BUDGET);
}
export const buildAttachmentReplayPayloadSignature = buildActionQueuePayloadSignature;

export function hasExactActionIdentity(left: QueuedAction, right: QueuedAction): boolean {
  return left.id === right.id
    && left.operationId === right.operationId
    && left.type === right.type
    && left.entityType === right.entityType
    && left.entityId === right.entityId
    && buildActionQueuePayloadSignature(left.payload) === buildActionQueuePayloadSignature(right.payload);
}

export function canonicalizePersistedValue(value: unknown): string {
  return canonicalizeValueWithBudget(value, 'persisted', CANONICAL_VALUE_BUDGET);
}

/** JSON-shaped canonicalization: undefined object fields are omitted and array holes become null. */
export function canonicalizeJsonValue(value: unknown): string {
  return canonicalizeValueWithBudget(value, 'json', CANONICAL_VALUE_BUDGET);
}

/**
 * Coalesce exact persisted duplicates without collapsing distinct representations.
 * Persisted canonicalization preserves undefined-vs-omitted and payload/evidence
 * differences, so only canonical-equivalent copies are removed.
 */
export function dedupeExactPersistedValues<T>(items: readonly T[]): T[] {
  const seen = new Set<string>();
  const unique: T[] = [];
  for (const item of items) {
    let identity: string;
    try {
      identity = canonicalizePersistedValue(item);
    } catch {
      // Malformed evidence is retained verbatim for inspection and export.
      unique.push(item);
      continue;
    }
    if (seen.has(identity)) continue;
    seen.add(identity);
    unique.push(item);
  }
  return unique;
}
export function haveExactPersistedActions(left: QueuedAction[], right: QueuedAction[]): boolean { return canonicalizePersistedValue(left) === canonicalizePersistedValue(right); }
export async function digestPersistedActions(actions: QueuedAction[]): Promise<string> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) throw new Error('Web Crypto SHA-256 is unavailable');
  const bytes = new TextEncoder().encode(canonicalizePersistedValue(actions));
  const digest = await subtle.digest('SHA-256', bytes);
  return `sha256:${Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('')}`;
}

async function hasContentBoundTransitionDigests(
  transition: QueueBackupPersonalRestoreTransition,
): Promise<boolean> {
  const [preimageDigest, restoredDigest, preparedActionsDigest] = await Promise.all([
    digestPersistedActions(transition.preimage),
    digestPersistedActions(transition.restoredActions),
    digestPersistedActions([...transition.preimage, ...transition.restoredActions]),
  ]);
  return transition.preimageDigest === preimageDigest
    && transition.restoredDigest === restoredDigest
    && transition.preparedActionsDigest === preparedActionsDigest;
}

function isRecord(value: unknown): value is Record<string, unknown> { return value !== null && typeof value === 'object' && !Array.isArray(value); }
export function isPersistedQueuedAction(value: unknown): value is QueuedAction {
  if (!isRecord(value)) return false;
  return typeof value['id'] === 'string' && value['id'].length > 0
    && typeof value['operationId'] === 'string' && value['operationId'].length > 0
    && (value['type'] === 'create' || value['type'] === 'update' || value['type'] === 'delete')
    && typeof value['entityType'] === 'string' && value['entityType'].length > 0
    && typeof value['entityId'] === 'string' && value['entityId'].length > 0
    && isRecord(value['payload'])
    && typeof value['timestamp'] === 'number' && Number.isFinite(value['timestamp'])
    && Number.isInteger(value['retryCount']) && (value['retryCount'] as number) >= 0;
}

export function isQueueBackupPersonalRestoreTransition(
  value: unknown,
): value is QueueBackupPersonalRestoreTransition {
  if (!isRecord(value)) return false;
  return value['schemaVersion'] === 1
    && value['state'] === 'prepared'
    && typeof value['ownerUserId'] === 'string' && value['ownerUserId'].length > 0
    && typeof value['token'] === 'string' && value['token'].length > 0
    && Array.isArray(value['preimage'])
    && value['preimage'].every(isPersistedQueuedAction)
    && isSha256Digest(value['preimageDigest'])
    && Array.isArray(value['restoredActions'])
    && value['restoredActions'].every(isPersistedQueuedAction)
    && isSha256Digest(value['restoredDigest'])
    && isSha256Digest(value['preparedActionsDigest'])
    && typeof value['preparedAt'] === 'string';
}

export function isQueueBackupPersonalRestoreReceipt(
  value: unknown,
): value is QueueBackupPersonalRestoreReceipt {
  if (!isRecord(value)) return false;
  return typeof value['id'] === 'string'
    && value['kind'] === 'queue-backup-personal-restore-receipt'
    && value['schemaVersion'] === 1
    && typeof value['ownerUserId'] === 'string' && value['ownerUserId'].length > 0
    && typeof value['token'] === 'string' && value['token'].length > 0
    && (value['outcome'] === 'finalized' || value['outcome'] === 'rolled-back')
    && isSha256Digest(value['preimageDigest'])
    && isSha256Digest(value['restoredDigest'])
    && isSha256Digest(value['preparedActionsDigest'])
    && isSha256Digest(value['resultDigest'])
    && typeof value['completedAt'] === 'string';
}

export function getQueueBackupPersonalRestoreReceiptId(ownerUserId: string, token: string): string {
  return `queue-backup-personal-restore-receipt:${encodeURIComponent(ownerUserId)}:${encodeURIComponent(token)}`;
}

function actionKeysAreUnique(actions: QueuedAction[]): boolean {
  const ids = new Set<string>();
  const operations = new Set<string>();
  return actions.every(action => {
    if (ids.has(action.id) || operations.has(action.operationId)) return false;
    ids.add(action.id);
    operations.add(action.operationId);
    return true;
  });
}

function containsExactAction(actions: QueuedAction[], expected: QueuedAction): boolean {
  const signature = canonicalizePersistedValue(expected);
  return actions.filter(action => canonicalizePersistedValue(action) === signature).length === 1;
}

export function preservesPreparedRestoreActions(
  current: QueuedAction[],
  next: QueuedAction[],
  transition: QueueBackupPersonalRestoreTransition,
): boolean {
  if (!isQueueBackupPersonalRestoreTransition(transition)) return false;
  const protectedActions = [...transition.preimage, ...transition.restoredActions];
  if (!actionKeysAreUnique(protectedActions) || !actionKeysAreUnique(current) || !actionKeysAreUnique(next)) return false;
  return protectedActions.every(action =>
    containsExactAction(current, action) && containsExactAction(next, action));
}

export interface QueueBackupPersonalRestorePlan {
  result: QueueBackupPersonalRestoreResult;
  nextActions?: QueuedAction[];
  nextTransition?: QueueBackupPersonalRestoreTransition | null;
  receipt?: QueueBackupPersonalRestoreReceipt;
}

interface QueueBackupPersonalRestorePlannerInput {
  ownerUserId: string;
  command: QueueBackupPersonalRestoreCommand;
  currentActions: QueuedAction[];
  transition?: unknown;
  receipt?: unknown;
}

export async function planQueueBackupPersonalRestore(
  input: QueueBackupPersonalRestorePlannerInput,
): Promise<QueueBackupPersonalRestorePlan> {
  const { ownerUserId, command, currentActions } = input;
  const suppliedActions = command.kind === 'prepare'
    ? [...command.expectedActions, ...command.restoredActions]
    : [];
  if (!command.token || !currentActions.every(isPersistedQueuedAction)
    || !suppliedActions.every(isPersistedQueuedAction)
    || !actionKeysAreUnique(currentActions)) {
    return { result: { status: 'rejected', reason: 'malformed-record' } };
  }
  if (input.receipt !== undefined) {
    return planExistingReceipt(ownerUserId, command, input.receipt);
  }
  return command.kind === 'prepare'
    ? planPersonalRestorePreparation(input, command)
    : planPersonalRestoreTerminal(input, command);
}

function planExistingReceipt(
  ownerUserId: string,
  command: QueueBackupPersonalRestoreCommand,
  receipt: unknown,
): QueueBackupPersonalRestorePlan {
  if (!isQueueBackupPersonalRestoreReceipt(receipt)
    || receipt.ownerUserId !== ownerUserId
    || receipt.token !== command.token) {
    return { result: { status: 'rejected', reason: 'malformed-record' } };
  }
  if (command.kind === 'prepare') {
    return { result: { status: 'rejected', reason: 'terminal-conflict' } };
  }
  const expected = command.kind === 'finalize' ? 'finalized' : 'rolled-back';
  return { result: receipt.outcome === expected
    ? { status: expected === 'finalized' ? 'already-finalized' : 'already-rolled-back' }
    : { status: 'rejected', reason: 'terminal-conflict' } };
}

async function planPersonalRestorePreparation(
  input: QueueBackupPersonalRestorePlannerInput,
  command: Extract<QueueBackupPersonalRestoreCommand, { kind: 'prepare' }>,
): Promise<QueueBackupPersonalRestorePlan> {
  const preimageDigest = await digestPersistedActions(command.expectedActions);
  const restoredDigest = await digestPersistedActions(command.restoredActions);
  if (input.transition !== undefined) {
    return planExistingPreparation(input.ownerUserId, command.token, input.currentActions, input.transition, {
      preimageDigest,
      restoredDigest,
    });
  }
  if (!haveExactPersistedActions(input.currentActions, command.expectedActions)) {
    return { result: { status: 'rejected', reason: 'identity-mismatch' } };
  }
  const preparedActions = [...input.currentActions, ...command.restoredActions];
  if (!actionKeysAreUnique(preparedActions)) {
    return { result: { status: 'rejected', reason: 'identity-conflict' } };
  }
  const nextTransition: QueueBackupPersonalRestoreTransition = {
    schemaVersion: 1,
    state: 'prepared',
    ownerUserId: input.ownerUserId,
    token: command.token,
    preimage: input.currentActions,
    preimageDigest,
    restoredActions: command.restoredActions,
    restoredDigest,
    preparedActionsDigest: await digestPersistedActions(preparedActions),
    preparedAt: new Date().toISOString(),
  };
  return { result: { status: 'prepared' }, nextActions: preparedActions, nextTransition };
}

async function planExistingPreparation(
  ownerUserId: string,
  token: string,
  currentActions: QueuedAction[],
  transition: unknown,
  digests: { preimageDigest: string; restoredDigest: string },
): Promise<QueueBackupPersonalRestorePlan> {
  if (!isQueueBackupPersonalRestoreTransition(transition)
    || transition.ownerUserId !== ownerUserId) {
    return { result: { status: 'rejected', reason: 'malformed-record' } };
  }
  if (transition.token !== token) {
    return { result: { status: 'rejected', reason: 'transition-conflict' } };
  }
  if (!await hasContentBoundTransitionDigests(transition)) {
    return { result: { status: 'rejected', reason: 'identity-mismatch' } };
  }
  if (!preservesPreparedRestoreActions(currentActions, currentActions, transition)) {
    return { result: { status: 'rejected', reason: 'identity-mismatch' } };
  }
  return { result: transition.preimageDigest === digests.preimageDigest
    && transition.restoredDigest === digests.restoredDigest
    ? { status: 'already-prepared' }
    : { status: 'rejected', reason: 'identity-mismatch' } };
}

async function planPersonalRestoreTerminal(
  input: QueueBackupPersonalRestorePlannerInput,
  command: Extract<QueueBackupPersonalRestoreCommand, { kind: 'finalize' | 'rollback' }>,
): Promise<QueueBackupPersonalRestorePlan> {
  const { transition } = input;
  if (transition === undefined) {
    return { result: { status: 'rejected', reason: 'not-prepared' } };
  }
  if (!isQueueBackupPersonalRestoreTransition(transition)
    || transition.ownerUserId !== input.ownerUserId) {
    return { result: { status: 'rejected', reason: 'malformed-record' } };
  }
  if (transition.token !== command.token) {
    return { result: { status: 'rejected', reason: 'transition-conflict' } };
  }
  if (!await hasContentBoundTransitionDigests(transition)) {
    return { result: { status: 'rejected', reason: 'identity-mismatch' } };
  }
  if (!preservesPreparedRestoreActions(input.currentActions, input.currentActions, transition)) {
    return { result: { status: 'rejected', reason: 'identity-mismatch' } };
  }
  const removed = command.kind === 'finalize' ? transition.preimage : transition.restoredActions;
  const removedSignatures = new Set(removed.map(action => canonicalizePersistedValue(action)));
  const nextActions = input.currentActions.filter(action =>
    !removedSignatures.has(canonicalizePersistedValue(action)));
  const outcome = command.kind === 'finalize' ? 'finalized' : 'rolled-back';
  const receipt: QueueBackupPersonalRestoreReceipt = {
    id: getQueueBackupPersonalRestoreReceiptId(input.ownerUserId, command.token),
    kind: 'queue-backup-personal-restore-receipt',
    schemaVersion: 1,
    ownerUserId: input.ownerUserId,
    token: command.token,
    outcome,
    preimageDigest: transition.preimageDigest,
    restoredDigest: transition.restoredDigest,
    preparedActionsDigest: transition.preparedActionsDigest,
    resultDigest: await digestPersistedActions(nextActions),
    completedAt: new Date().toISOString(),
  };
  return {
    result: { status: outcome },
    nextActions,
    nextTransition: null,
    receipt,
  };
}
