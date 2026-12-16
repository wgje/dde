import type { OfflineCommandRecord, OfflineCommandStoreCommandStatus } from '../../../../services/sync/offline-command-store';
import {
  compareOfflineSyncCommandOrder,
  parseOfflineSyncCommand,
  type OfflineSyncCommandEnvelope,
} from '../../../../services/sync/offline-sync-command-envelope';

export interface OfflineSyncReplayDependencyFrontierOptions {
  readonly ownerUserId: string;
  readonly records: readonly OfflineCommandRecord<unknown>[];
}

export interface OfflineSyncReplayFrontierStats {
  readonly dependencyEdges: number;
  readonly readyPushes: number;
  readonly readyPops: number;
  readonly invalidRecords: number;
}

interface FrontierNode {
  readonly record: OfflineCommandRecord<OfflineSyncCommandEnvelope>;
  readonly command: OfflineSyncCommandEnvelope;
  unresolvedDependencies: number;
}

/**
 * Validates owner/envelope identity once, then maintains a stable ready queue
 * whose nodes become eligible only after every dependency has a durable ACK.
 */
export class OfflineSyncReplayDependencyFrontier {
  private readonly dependents = new Map<string, FrontierNode[]>();
  private readonly acknowledgedOperationIds = new Set<string>();
  private readonly ready: FrontierNode[] = [];
  private readonly invalid: Array<OfflineCommandRecord<unknown>> = [];
  private dependencyEdges = 0;
  private readyPushes = 0;
  private readyPops = 0;

  constructor(options: OfflineSyncReplayDependencyFrontierOptions) {
    const active: FrontierNode[] = [];
    // No row with an ambiguous operation identity can grant dependency authority,
    // including an ACK that conflicts with another terminal or malformed row.
    const counts = new Map<string, number>();
    for (const record of options.records) {
      if (typeof record?.operationId === 'string') {
        counts.set(record.operationId, (counts.get(record.operationId) ?? 0) + 1);
      }
    }
    for (const record of options.records) {
      const command = readValidEnvelope(record, options.ownerUserId);
      if (!command || (counts.get(record.operationId) ?? 0) > 1) {
        this.invalid.push(record);
      } else {
        const validRecord = { ...record, command };
        if (record.status === 'acked') {
          this.acknowledgedOperationIds.add(record.operationId);
        } else if (isActiveStatus(record.status)) {
          active.push({ record: validRecord, command, unresolvedDependencies: 0 });
        }
      }
    }

    for (const node of active) {
      for (const dependencyId of new Set(node.command.dependencyOperationIds)) {
        this.dependencyEdges += 1;
        if (this.acknowledgedOperationIds.has(dependencyId)) continue;
        node.unresolvedDependencies += 1;
        const waiters = this.dependents.get(dependencyId) ?? [];
        waiters.push(node);
        this.dependents.set(dependencyId, waiters);
      }
      if (node.unresolvedDependencies === 0) this.pushReadyNode(node);
    }
  }

  get invalidRecords(): readonly OfflineCommandRecord<unknown>[] {
    return this.invalid;
  }

  get stats(): OfflineSyncReplayFrontierStats {
    return {
      dependencyEdges: this.dependencyEdges,
      readyPushes: this.readyPushes,
      readyPops: this.readyPops,
      invalidRecords: this.invalid.length,
    };
  }

  takeReady(): OfflineCommandRecord<OfflineSyncCommandEnvelope> | null {
    const node = this.popReady();
    if (!node) return null;
    this.readyPops += 1;
    return node.record;
  }

  acknowledge(operationId: string): void {
    if (this.acknowledgedOperationIds.has(operationId)) return;
    this.acknowledgedOperationIds.add(operationId);
    const waiters = this.dependents.get(operationId);
    if (!waiters) return;
    this.dependents.delete(operationId);
    for (const waiter of waiters) {
      if (waiter.unresolvedDependencies <= 0) continue;
      waiter.unresolvedDependencies -= 1;
      if (waiter.unresolvedDependencies === 0) this.pushReadyNode(waiter);
    }
  }

  private pushReadyNode(node: FrontierNode): void {
    this.ready.push(node);
    this.readyPushes += 1;
    let index = this.ready.length - 1;
    while (index > 0) {
      const parent = Math.floor((index - 1) / 2);
      if (this.compare(this.ready[parent], node) <= 0) break;
      this.ready[index] = this.ready[parent];
      index = parent;
    }
    this.ready[index] = node;
  }

  private popReady(): FrontierNode | null {
    if (this.ready.length === 0) return null;
    const first = this.ready[0];
    const last = this.ready.pop() as FrontierNode;
    if (this.ready.length === 0) return first;
    let index = 0;
    while (true) {
      const left = index * 2 + 1;
      const right = left + 1;
      if (left >= this.ready.length) break;
      const child = right < this.ready.length && this.compare(this.ready[right], this.ready[left]) < 0
        ? right
        : left;
      if (this.compare(last, this.ready[child]) <= 0) break;
      this.ready[index] = this.ready[child];
      index = child;
    }
    this.ready[index] = last;
    return first;
  }

  private compare(left: FrontierNode, right: FrontierNode): number {
    return compareOfflineSyncCommandOrder(left.command, right.command)
      || left.record.operationId.localeCompare(right.record.operationId);
  }
}

function readValidEnvelope(
  record: OfflineCommandRecord<unknown>,
  ownerUserId: string,
): OfflineSyncCommandEnvelope | null {
  if (!hasValidEnvelopeIdentity(record, ownerUserId)) return null;
  let serialized: string | null = null;
  try {
    const candidate = JSON.stringify(record.command);
    serialized = typeof candidate === 'string' ? candidate : null;
  } catch {
    // Circular payloads cannot be a valid JSON envelope; retain the original row as invalid.
    serialized = null;
  }
  if (serialized === null) return null;
  const parsed = parseOfflineSyncCommand(serialized);
  if (parsed.kind !== 'valid') return null;
  // Older local reconciliation recorded a rejection only on the outer row.
  // It is terminal evidence and can never serve as an ACK or replay candidate.
  const statusMatches = parsed.value.status === record.status
    || (record.status === 'rejected' && isActiveStatus(parsed.value.status));
  return parsed.value.ownerUserId === ownerUserId
    && parsed.value.operationId === record.operationId
    && parsed.value.entityType === record.entityType
    && parsed.value.entityId === record.entityId
    && statusMatches
    ? parsed.value
    : null;
}

function hasValidEnvelopeIdentity(
  record: OfflineCommandRecord<unknown>,
  ownerUserId: string,
): boolean {
  if (!record || typeof record !== 'object' || Array.isArray(record)) return false;
  const requiredStrings = ['ownerUserId', 'operationId', 'entityType', 'entityId', 'key'] as const;
  if (!requiredStrings.every(field => {
    const value = record[field];
    return typeof value === 'string' && value.length > 0;
  })) return false;
  return record.ownerUserId === ownerUserId
    && record.key === `${ownerUserId}:command:${record.operationId}`;
}

function isActiveStatus(status: OfflineCommandStoreCommandStatus): boolean {
  return status === 'pending' || status === 'sent' || status === 'unknown';
}
