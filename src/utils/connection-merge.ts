import type { Connection } from '../models';
import { compareLwwTimestamp } from './timestamp-order';

export type ConnectionMergeIssue =
  | {
      code: 'connection-endpoint-identity-conflict';
      source: string;
      target: string;
      candidateIds: string[];
      message: string;
    }
  | {
      code: 'connection-id-payload-conflict';
      id: string;
      sourceTargets: Array<{ source: string; target: string }>;
      message: string;
    }
  | {
      code: 'connection-identity-version-conflict';
      id: string;
      versions: Array<1 | 2>;
      message: string;
    }
  | {
      code: 'connection-duplicate-id';
      id: string;
      duplicates: Array<{ side: 'local' | 'remote'; count: number }>;
      message: string;
    };

export interface ConnectionMergeResult {
  connections: Connection[];
  issues: ConnectionMergeIssue[];
}

export interface MergeConnectionsInput {
  local: readonly Connection[];
  remote: readonly Connection[];
}

interface PreflightBuckets {
  endpoints: Map<string, { source: string; target: string; ids: Set<string> }>;
  payloads: Map<string, {
    sourceTargets: Set<string>;
    versions: Set<1 | 2>;
    localCount: number;
    remoteCount: number;
  }>;
}

function connectionIdentityVersion(connection: Connection): 1 | 2 {
  return connection.identityVersion ?? 1;
}

function endpointKey(connection: Pick<Connection, 'source' | 'target'>): string {
  return JSON.stringify([connection.source, connection.target]);
}

function sameEndpoints(left: Connection, right: Connection): boolean {
  return left.source === right.source && left.target === right.target;
}

function explicitIdentityVersion(connection: Connection): 1 | 2 | undefined {
  return connection.identityVersion;
}

function effectiveIdentityVersion(local: Connection, remote: Connection): 1 | 2 | undefined {
  const versions = [explicitIdentityVersion(local), explicitIdentityVersion(remote)]
    .filter((version): version is 1 | 2 => version !== undefined);
  if (versions.includes(2)) return 2;
  return versions.includes(1) ? 1 : undefined;
}

function withIdentityVersion(connection: Connection, version: 1 | 2 | undefined): Connection {
  if (version === undefined || connection.identityVersion === version) return connection;
  return { ...connection, identityVersion: version };
}

function mergeEqualFreshnessConnections(local: Connection, remote: Connection): Connection {
  const pickPreferredText = (localValue?: string, remoteValue?: string, preferLonger = false): string | undefined => {
    if (localValue && remoteValue) {
      if (localValue === remoteValue) return localValue;
      if (preferLonger) return remoteValue.length > localValue.length ? remoteValue : localValue;
      return localValue;
    }
    return localValue ?? remoteValue;
  };

  return {
    ...remote,
    ...local,
    id: local.id || remote.id,
    source: local.source || remote.source,
    target: local.target || remote.target,
    title: pickPreferredText(local.title, remote.title),
    description: pickPreferredText(local.description, remote.description, true),
    deletedAt: local.deletedAt ?? remote.deletedAt,
    updatedAt: local.updatedAt ?? remote.updatedAt,
    ...(effectiveIdentityVersion(local, remote) === undefined
      ? {}
      : { identityVersion: effectiveIdentityVersion(local, remote) }),
  };
}

function mergeById(local: Connection, remote: Connection): Connection {
  const version = effectiveIdentityVersion(local, remote);
  const localDeleted = Boolean(local.deletedAt);
  const remoteDeleted = Boolean(remote.deletedAt);
  if (localDeleted !== remoteDeleted) {
    return withIdentityVersion(localDeleted ? local : remote, version);
  }

  if (localDeleted && remoteDeleted) {
    return withIdentityVersion(
      compareLwwTimestamp(local.deletedAt, remote.deletedAt) < 0 ? local : remote,
      version,
    );
  }

  const comparison = compareLwwTimestamp(local.updatedAt, remote.updatedAt);
  if (comparison === 0) {
    return withIdentityVersion(mergeEqualFreshnessConnections(local, remote), version);
  }
  return withIdentityVersion(comparison > 0 ? local : remote, version);
}

function buildPreflightBuckets(local: readonly Connection[], remote: readonly Connection[]): PreflightBuckets {
  const endpoints = new Map<string, { source: string; target: string; ids: Set<string> }>();
  const payloads: PreflightBuckets['payloads'] = new Map();

  for (const [side, connections] of [['local', local], ['remote', remote]] as const) {
    for (const connection of connections) {
      if (!connection.deletedAt && connectionIdentityVersion(connection) === 1) {
        const key = endpointKey(connection);
        const endpoint = endpoints.get(key);
        if (endpoint) endpoint.ids.add(connection.id);
        else endpoints.set(key, { source: connection.source, target: connection.target, ids: new Set([connection.id]) });
      }

      const payload = payloads.get(connection.id) ?? {
        sourceTargets: new Set<string>(),
        versions: new Set<1 | 2>(),
        localCount: 0,
        remoteCount: 0,
      };
      payload.sourceTargets.add(endpointKey(connection));
      const version = explicitIdentityVersion(connection);
      if (version !== undefined) payload.versions.add(version);
      if (side === 'local') payload.localCount += 1;
      else payload.remoteCount += 1;
      payloads.set(connection.id, payload);
    }
  }

  return { endpoints, payloads };
}

function endpointIssues(buckets: PreflightBuckets): ConnectionMergeIssue[] {
  const issues: ConnectionMergeIssue[] = [];
  for (const endpoint of buckets.endpoints.values()) {
    if (endpoint.ids.size < 2) continue;
    const candidateIds = [...endpoint.ids];
    issues.push({
      code: 'connection-endpoint-identity-conflict',
      source: endpoint.source,
      target: endpoint.target,
      candidateIds,
      message: 'connection endpoint identity conflict: ' + endpoint.source + '->' + endpoint.target
        + ' (v1 ' + candidateIds.join(', ') + ')',
    });
  }
  return issues;
}

function payloadIssues(buckets: PreflightBuckets): ConnectionMergeIssue[] {
  const issues: ConnectionMergeIssue[] = [];
  for (const [id, payload] of buckets.payloads) {
    const duplicates = (['local', 'remote'] as const)
      .map(side => ({ side, count: side === 'local' ? payload.localCount : payload.remoteCount }))
      .filter(item => item.count > 1);
    if (duplicates.length > 0) {
      issues.push({
        code: 'connection-duplicate-id',
        id,
        duplicates,
        message: 'connection id ' + id + ' appears more than once on '
          + duplicates.map(item => item.side + ' (' + item.count + ')').join(' and '),
      });
    }

    if (payload.sourceTargets.size > 1) {
      const sourceTargets = [...payload.sourceTargets].map(key => {
        const parsed = JSON.parse(key) as [string, string];
        return { source: parsed[0], target: parsed[1] };
      });
      issues.push({
        code: 'connection-id-payload-conflict',
        id,
        sourceTargets,
        message: 'connection id ' + id + ' has conflicting source/target payloads',
      });
    }

    if (payload.versions.size > 1) {
      const versions = [...payload.versions].sort((left, right) => left - right);
      issues.push({
        code: 'connection-identity-version-conflict',
        id,
        versions,
        message: 'connection id ' + id + ' has conflicting identity versions: ' + versions.join(', '),
      });
    }
  }
  return issues;
}

function preflightIssues(local: readonly Connection[], remote: readonly Connection[]): ConnectionMergeIssue[] {
  const buckets = buildPreflightBuckets(local, remote);
  return [...endpointIssues(buckets), ...payloadIssues(buckets)];
}

/**
 * Merge connections by entity id. Endpoints are not identity: v2 relations may
 * legitimately share endpoints. Tombstone wins; alive ties keep the richer
 * legacy field choice. Invalid v1 endpoint collisions, same-side duplicate
 * ids, and same-id payload conflicts preserve the original inputs and return
 * an explainable issue.
 */
export function mergeConnections(input: MergeConnectionsInput): ConnectionMergeResult {
  const issues = preflightIssues(input.local, input.remote);
  if (issues.length > 0) {
    return { connections: [...input.local, ...input.remote], issues };
  }

  const localById = new Map(input.local.map(connection => [connection.id, connection]));
  const remoteById = new Map(input.remote.map(connection => [connection.id, connection]));
  const ids = new Set([...localById.keys(), ...remoteById.keys()]);
  const connections: Connection[] = [];

  for (const id of ids) {
    const local = localById.get(id);
    const remote = remoteById.get(id);
    if (!local) {
      if (remote) connections.push(remote);
      continue;
    }
    if (!remote) {
      connections.push(local);
      continue;
    }
    if (sameEndpoints(local, remote)) connections.push(mergeById(local, remote));
  }

  return { connections, issues: [] };
}
