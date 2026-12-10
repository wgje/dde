import { Injectable, inject } from '@angular/core';

import { Connection, Project } from '../../../../models';
import { ProjectStateService } from '../../../../services/project-state.service';
import { LoggerService } from '../../../../services/logger.service';
import { getConnectionFreshnessTimestamp } from './connection-sync-freshness.helpers';
import {
  isSyncResponseVersionCurrent,
  type SyncResponseVersionSnapshot,
} from './sync-response-version-guard';

export interface EndpointConnectionMatch {
  id: string;
  deleted_at: string | null;
  updated_at?: string | null;
  title?: string | null;
  description?: string | null;
  identity_version?: 1 | 2;
  relation_kind?: 'dependency' | 'reference' | null;
}

@Injectable({ providedIn: 'root' })
export class ConnectionCanonicalIdentityService {
  private readonly projectState = inject(ProjectStateService);
  private readonly logger = inject(LoggerService).category('ConnectionCanonicalIdentity');

  updateProjectsFromCurrentData(mutator: (projects: Project[]) => Project[]): void {
    const projectState = this.projectState as ProjectStateService & {
      getProjectsWithCurrentData?: () => Project[];
      setProjects?: (projects: Project[]) => void;
    };

    if (typeof projectState.getProjectsWithCurrentData === 'function' && typeof projectState.setProjects === 'function') {
      projectState.setProjects(mutator(projectState.getProjectsWithCurrentData()));
      return;
    }

    this.projectState.updateProjects(mutator);
  }

  normalizeLocalConnectionUpdatedAt(
    projectId: string,
    connection: Connection,
    serverUpdatedAt?: string | null,
    requestVersion?: SyncResponseVersionSnapshot,
  ): void {
    if (!serverUpdatedAt) {
      return;
    }

    const connectionId = connection.id;
    if (this.shouldSkipConnectionObjectUpdatedAtWriteback(
      projectId,
      connection,
      connectionId,
      serverUpdatedAt,
      requestVersion,
    )) {
      return;
    }

    if (this.applyConnectionUpdatedAtToLocalStore(
      projectId,
      connectionId,
      serverUpdatedAt,
      requestVersion,
    )) {
      this.logSkippedConnectionStoreUpdatedAtWriteback(
        connectionId,
        projectId,
        serverUpdatedAt,
        requestVersion,
      );
      return;
    }

    connection.updatedAt = serverUpdatedAt;
  }

  private shouldSkipConnectionObjectUpdatedAtWriteback(
    projectId: string,
    connection: Connection,
    connectionId: string,
    serverUpdatedAt: string,
    requestVersion?: SyncResponseVersionSnapshot,
  ): boolean {
    if (!requestVersion || isSyncResponseVersionCurrent(requestVersion, [connection])) {
      return false;
    }

    this.logger.debug('跳过旧 connection 成功响应的对象时间戳回写', {
      connectionId,
      projectId,
      requestUpdatedAt: requestVersion.updatedAt,
      requestDeletedAt: requestVersion.deletedAt,
      currentUpdatedAt: connection.updatedAt ?? null,
      currentDeletedAt: connection.deletedAt ?? null,
      serverUpdatedAt,
    });
    return true;
  }

  private applyConnectionUpdatedAtToLocalStore(
    projectId: string,
    connectionId: string,
    serverUpdatedAt: string,
    requestVersion?: SyncResponseVersionSnapshot,
  ): boolean {
    let localVersionChanged = false;

    this.updateProjectsFromCurrentData(projects => projects.map(project => {
      if (project.id !== projectId) {
        return project;
      }

      const projectConnections = project.connections ?? [];
      const currentConnection = projectConnections.find(item => item.id === connectionId);
      if (
        requestVersion
        && currentConnection
        && !isSyncResponseVersionCurrent(requestVersion, [currentConnection])
      ) {
        localVersionChanged = true;
        return project;
      }

      let changed = false;
      const connections = projectConnections.map(item => {
        if (item.id !== connectionId || item.updatedAt === serverUpdatedAt) {
          return item;
        }

        changed = true;
        return {
          ...item,
          updatedAt: serverUpdatedAt,
        };
      });

      return changed
        ? {
            ...project,
            connections,
          }
        : project;
    }));

    return localVersionChanged;
  }

  private logSkippedConnectionStoreUpdatedAtWriteback(
    connectionId: string,
    projectId: string,
    serverUpdatedAt: string,
    requestVersion?: SyncResponseVersionSnapshot,
  ): void {
    this.logger.debug('跳过旧 connection 成功响应的 store 时间戳回写', {
      connectionId,
      projectId,
      requestUpdatedAt: requestVersion?.updatedAt ?? null,
      requestDeletedAt: requestVersion?.deletedAt ?? null,
      serverUpdatedAt,
    });
  }

  applyCanonicalConnectionState(
    projectId: string,
    connection: Connection,
    canonicalMatch: EndpointConnectionMatch,
  ): void {
    this.hydrateConnectionFromCanonicalMatch(connection, canonicalMatch);
    this.applyCanonicalConnectionPatchToLocalStore(projectId, canonicalMatch.id, canonicalMatch);
  }

  isCanonicalMatchAtLeastAsFresh(
    canonicalMatch: EndpointConnectionMatch,
    localConnection: Connection,
  ): boolean {
    const localFreshness = getConnectionFreshnessTimestamp(
      localConnection.updatedAt,
      localConnection.deletedAt,
    );
    const canonicalFreshness = getConnectionFreshnessTimestamp(
      canonicalMatch.updated_at,
      canonicalMatch.deleted_at,
    );

    return canonicalFreshness >= localFreshness && canonicalFreshness > 0;
  }

  applyCanonicalConnectionPatchToLocalStore(
    projectId: string,
    connectionId: string,
    canonicalMatch: EndpointConnectionMatch,
  ): void {
    this.updateProjectsFromCurrentData(projects => projects.map(project => {
      if (project.id !== projectId) {
        return project;
      }

      let changed = false;
      const connections = (project.connections || []).map(connection => {
        if (connection.id !== connectionId) {
          return connection;
        }

        changed = true;
        return {
          ...connection,
          title: Object.prototype.hasOwnProperty.call(canonicalMatch, 'title')
            ? canonicalMatch.title ?? undefined
            : connection.title,
          description: Object.prototype.hasOwnProperty.call(canonicalMatch, 'description')
            ? canonicalMatch.description ?? undefined
            : connection.description,
          ...(canonicalMatch.relation_kind === 'dependency' || canonicalMatch.relation_kind === 'reference'
            ? { relationKind: canonicalMatch.relation_kind }
            : {}),
          deletedAt: canonicalMatch.deleted_at ?? undefined,
          updatedAt: canonicalMatch.updated_at ?? connection.updatedAt,
        };
      });

      return changed
        ? {
            ...project,
            connections,
          }
        : project;
    }));
  }

  private hydrateConnectionFromCanonicalMatch(
    connection: Connection,
    canonicalMatch: EndpointConnectionMatch,
    fallbackConnection?: Connection | null,
  ): void {
    connection.title = Object.prototype.hasOwnProperty.call(canonicalMatch, 'title')
      ? canonicalMatch.title ?? undefined
      : fallbackConnection?.title ?? connection.title;
    connection.description = Object.prototype.hasOwnProperty.call(canonicalMatch, 'description')
      ? canonicalMatch.description ?? undefined
      : fallbackConnection?.description ?? connection.description;
    if (canonicalMatch.relation_kind === 'dependency' || canonicalMatch.relation_kind === 'reference') {
      connection.relationKind = canonicalMatch.relation_kind;
    }
    connection.deletedAt = canonicalMatch.deleted_at ?? undefined;
    connection.updatedAt = canonicalMatch.updated_at ?? fallbackConnection?.updatedAt ?? connection.updatedAt;
  }

}
