import { Injectable, inject } from '@angular/core';
import type { SupabaseClient } from '@supabase/supabase-js';

import type { Connection } from '../../../../models';
import { LoggerService } from '../../../../services/logger.service';
import { type EnhancedError } from '../../../../utils/supabase-error';
import {
  ConnectionCanonicalIdentityService,
  type EndpointConnectionMatch,
} from './connection-canonical-identity.service';
import { pickNewestDeletedEndpointMatch } from './connection-sync-conflict.helpers';
import {
  assertConnectionReplayFenceCurrent,
  type ConnectionActionQueueReplayFence,
} from './connection-sync-operations.helpers';

export function createConnectionEndpointIdentityConflictError(
  connection: Connection,
  projectId: string,
  remoteConnectionId: string,
): EnhancedError {
  return Object.assign(
    new Error('远端同端点关系已由不同关系 ID 占用，已保留本地关系等待显式解决'),
    {
      name: 'ConnectionEndpointIdentityConflictError',
      errorType: 'ConnectionEndpointIdentityConflictError',
      code: 'CONNECTION_ENDPOINT_IDENTITY_CONFLICT',
      isRetryable: false,
      details: `connectionId=${connection.id}, remoteConnectionId=${remoteConnectionId}, projectId=${projectId}, source=${connection.source}, target=${connection.target}`,
    },
  ) as EnhancedError;
}

@Injectable({ providedIn: 'root' })
export class ConnectionCanonicalPrecheckService {
  private readonly logger = inject(LoggerService).category('ConnectionSyncOps');
  private readonly canonicalIdentity = inject(ConnectionCanonicalIdentityService);

  async applyCanonicalEndpointPrecheck(
    client: SupabaseClient,
    projectId: string,
    connection: Connection,
    replayFence?: ConnectionActionQueueReplayFence,
  ): Promise<void> {
    assertConnectionReplayFenceCurrent(replayFence);
    const canonicalEndpointMatch = await this.lookupCanonicalEndpointMatch(
      client, projectId, connection, replayFence,
    );
    assertConnectionReplayFenceCurrent(replayFence);
    if (!canonicalEndpointMatch) {
      return;
    }

    // Endpoint siblings may coexist in v2, but can never hydrate one another.
    // Legacy v1 still exposes an explicit identity conflict rather than rebinding.
    if (canonicalEndpointMatch.id !== connection.id) {
      if (connection.identityVersion === 2 || canonicalEndpointMatch.identity_version === 2) return;
      this.logger.warn('远端同端点关系已由不同关系 ID 占用，拒绝静默改写本地身份', {
        connectionId: connection.id,
        existingConnectionId: canonicalEndpointMatch.id,
        projectId,
        source: connection.source,
        target: connection.target,
        remoteDeletedAt: canonicalEndpointMatch.deleted_at,
        localDeletedAt: connection.deletedAt,
      });
      throw createConnectionEndpointIdentityConflictError(
        connection,
        projectId,
        canonicalEndpointMatch.id,
      );
    }

    // A response from a different protocol generation cannot authorize a local
    // upgrade/downgrade. The server write guard decides this without losing intent.
    if ((connection.identityVersion ?? 1) !== (canonicalEndpointMatch.identity_version ?? 1)) return;

    // Same relation id and protocol: reuse canonical state only when it is at
    // least as fresh. Endpoint equality alone never establishes identity.
    if (this.canonicalIdentity.isCanonicalMatchAtLeastAsFresh(canonicalEndpointMatch, connection)) {
      assertConnectionReplayFenceCurrent(replayFence);
      this.canonicalIdentity.applyCanonicalConnectionState(projectId, connection, canonicalEndpointMatch);
    }
  }

  async lookupCanonicalEndpointMatch(
    client: SupabaseClient,
    projectId: string,
    connection: Connection,
    replayFence?: ConnectionActionQueueReplayFence,
  ): Promise<EndpointConnectionMatch | null> {
    // canonical-match 查询是 upsert 前的软优化；网络/CORS 抛错时降级为未匹配，
    // 让 upsert 的唯一约束和后续 23505 分支继续兜底。
    let data: EndpointConnectionMatch[] | null = null;
    try {
      assertConnectionReplayFenceCurrent(replayFence);
      const response = await client
        .from('connections')
        .select('id,deleted_at,updated_at,title,description,identity_version,relation_kind')
        .eq('project_id', projectId)
        .eq('source_id', connection.source)
        .eq('target_id', connection.target);
      assertConnectionReplayFenceCurrent(replayFence);

      if (response.error) {
        return null;
      }
      data = response.data as EndpointConnectionMatch[] | null;
    } catch {
      // eslint-disable-next-line no-restricted-syntax -- canonical 预检查是软优化；网络/CORS 异常必须降级为未匹配，让 upsert 兜底
      return null;
    }

    if (!Array.isArray(data) || data.length === 0) {
      return null;
    }

    const exactMatch = data.find(match => match.id === connection.id);
    if (exactMatch) return exactMatch;

    const version = connection.identityVersion ?? 1;
    const sameVersionMatches = data.filter(match => (match.identity_version ?? 1) === version);
    const activeMatch = sameVersionMatches.find(match => !match.deleted_at) ?? null;
    return activeMatch ?? pickNewestDeletedEndpointMatch(sameVersionMatches);
  }
}
