import { TestBed } from '@angular/core/testing';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { Connection } from '../../../../models';
import { LoggerService } from '../../../../services/logger.service';
import {
  ConnectionCanonicalIdentityService,
  type EndpointConnectionMatch,
} from './connection-canonical-identity.service';
import { ConnectionCanonicalPrecheckService } from './connection-canonical-precheck.service';

describe('ConnectionCanonicalPrecheckService', () => {
  const mockLogger = {
    info: vi.fn(),
    warn: vi.fn(),
  };
  const canonicalIdentity = {
    applyCanonicalConnectionState: vi.fn(),
    isCanonicalMatchAtLeastAsFresh: vi.fn(() => false),
  };

  let service: ConnectionCanonicalPrecheckService;
  let endpointMatches: EndpointConnectionMatch[];

  const client = {
    from: vi.fn(() => ({
      select: vi.fn(() => ({
        eq: vi.fn(() => ({
          eq: vi.fn(() => ({
            eq: vi.fn(async () => ({ data: endpointMatches, error: null })),
          })),
        })),
      })),
    })),
  };

  beforeEach(() => {
    vi.clearAllMocks();
    endpointMatches = [];

    TestBed.configureTestingModule({
      providers: [
        ConnectionCanonicalPrecheckService,
        {
          provide: LoggerService,
          useValue: {
            category: vi.fn(() => mockLogger),
          },
        },
        {
          provide: ConnectionCanonicalIdentityService,
          useValue: canonicalIdentity,
        },
      ],
    });

    service = TestBed.inject(ConnectionCanonicalPrecheckService);
  });

  it('refuses endpoint-only identity rebind when both relations are legacy v1', async () => {
    const connection: Connection = {
      id: 'local-connection',
      source: 'source-task',
      target: 'target-task',
      title: 'Local relation',
      description: 'Local provenance',
      updatedAt: '2026-04-20T00:00:00.000Z',
    };
    endpointMatches = [{
      id: 'remote-connection',
      deleted_at: null,
      updated_at: '2026-04-20T00:01:00.000Z',
      title: 'Remote title',
      description: null,
      identity_version: 1,
    }];

    await expect(
      service.applyCanonicalEndpointPrecheck(client as never, 'project-1', connection),
    ).rejects.toMatchObject({
      name: 'ConnectionEndpointIdentityConflictError',
      code: 'CONNECTION_ENDPOINT_IDENTITY_CONFLICT',
      isRetryable: false,
    });

    expect(connection.id).toBe('local-connection');
    expect(connection.title).toBe('Local relation');
    expect(connection.description).toBe('Local provenance');
    expect(canonicalIdentity.applyCanonicalConnectionState).not.toHaveBeenCalled();
    expect(mockLogger.warn).toHaveBeenCalledWith(
      '远端同端点关系已由不同关系 ID 占用，拒绝静默改写本地身份',
      expect.objectContaining({
        connectionId: 'local-connection',
        existingConnectionId: 'remote-connection',
        projectId: 'project-1',
      }),
    );
  });

  it('applies remote state only when the endpoint match has the same relation id', async () => {
    const connection: Connection = {
      id: 'connection-a',
      source: 'source-task',
      target: 'target-task',
      updatedAt: '2026-04-20T00:00:00.000Z',
    };
    endpointMatches = [{
      id: 'connection-a',
      deleted_at: null,
      updated_at: '2026-04-20T00:01:00.000Z',
    }];
    canonicalIdentity.isCanonicalMatchAtLeastAsFresh.mockReturnValueOnce(true);

    await service.applyCanonicalEndpointPrecheck(client as never, 'project-1', connection);

    expect(canonicalIdentity.applyCanonicalConnectionState).toHaveBeenCalledWith(
      'project-1',
      connection,
      endpointMatches[0],
    );
  });

  it('allows an explicit v2 relation to coexist with the same endpoint', async () => {
    const connection: Connection = {
      id: 'new-v2',
      source: 'source-task',
      target: 'target-task',
      updatedAt: '2026-04-20T00:00:00.000Z',
      identityVersion: 2,
    };
    endpointMatches = [{
      id: 'legacy-v1',
      deleted_at: null,
      updated_at: '2026-04-20T00:00:30.000Z',
      identity_version: 1,
    }];

    await service.applyCanonicalEndpointPrecheck(client as never, 'project-1', connection);

    expect(connection.id).toBe('new-v2');
    expect(canonicalIdentity.applyCanonicalConnectionState).not.toHaveBeenCalled();
  });

  it('does not rebind a local tombstone onto a different active remote relation id', async () => {
    const connection: Connection = {
      id: 'local-deleted',
      source: 'source-task',
      target: 'target-task',
      deletedAt: '2026-04-20T00:00:00.000Z',
      updatedAt: '2026-04-20T00:00:00.000Z',
    };
    endpointMatches = [{
      id: 'remote-active',
      deleted_at: null,
      updated_at: '2026-04-20T00:01:00.000Z',
      identity_version: 1,
    }];

    await expect(
      service.applyCanonicalEndpointPrecheck(client as never, 'project-1', connection),
    ).rejects.toMatchObject({ code: 'CONNECTION_ENDPOINT_IDENTITY_CONFLICT' });

    expect(connection.deletedAt).toBe('2026-04-20T00:00:00.000Z');
  });
  describe('mixed-version endpoint identity', () => {
    const local = (version: 1 | 2): Connection => ({
      id: 'original-id', source: 'source-task', target: 'target-task',
      title: 'Keep original content', identityVersion: version,
      updatedAt: '2026-04-20T00:00:00.000Z',
    });
    const remote = (id: string, version: 1 | 2, deletedAt: string | null = null): EndpointConnectionMatch => ({
      id, identity_version: version, deleted_at: deletedAt,
      updated_at: '2026-04-20T00:01:00.000Z', title: `Remote ${id}`,
    });

    it.each([false, true])('prefers the exact relation id over fresher siblings, reversed=%s', async reverse => {
      const connection = local(2);
      const exact = remote(connection.id, 2);
      endpointMatches = [remote('legacy-sibling', 1), remote('v2-sibling', 2), exact];
      if (reverse) endpointMatches.reverse();
      canonicalIdentity.isCanonicalMatchAtLeastAsFresh.mockReturnValueOnce(true);
      await service.applyCanonicalEndpointPrecheck(client as never, 'project-1', connection);
      expect(canonicalIdentity.applyCanonicalConnectionState).toHaveBeenCalledExactlyOnceWith('project-1', connection, exact);
    });

    it.each([1, 2] as const)('never hydrates a distinct relation into a local v%s original', async version => {
      const connection = local(version);
      endpointMatches = [remote('other-id', version === 1 ? 2 : 1)];
      canonicalIdentity.isCanonicalMatchAtLeastAsFresh.mockReturnValueOnce(true);
      await service.applyCanonicalEndpointPrecheck(client as never, 'project-1', connection);
      expect(canonicalIdentity.applyCanonicalConnectionState).not.toHaveBeenCalled();
      expect(connection.title).toBe('Keep original content');
    });

    it('allows a v2 sibling without treating its fresher state as this relation', async () => {
      const connection = local(2);
      endpointMatches = [remote('other-v2-id', 2)];
      canonicalIdentity.isCanonicalMatchAtLeastAsFresh.mockReturnValueOnce(true);
      await service.applyCanonicalEndpointPrecheck(client as never, 'project-1', connection);
      expect(canonicalIdentity.applyCanonicalConnectionState).not.toHaveBeenCalled();
    });

    it('keeps an exact tombstone authoritative instead of an active sibling', async () => {
      const connection = local(2);
      const exact = remote(connection.id, 2, '2026-04-20T00:01:00.000Z');
      endpointMatches = [remote('active-sibling', 2), exact];
      await expect(service.lookupCanonicalEndpointMatch(client as never, 'project-1', connection)).resolves.toBe(exact);
    });

    it('still detects legacy identity conflicts when a v2 row is returned first', async () => {
      const connection = local(1);
      endpointMatches = [remote('v2-sibling', 2), remote('legacy-other-id', 1)];
      await expect(service.applyCanonicalEndpointPrecheck(client as never, 'project-1', connection))
        .rejects.toMatchObject({ code: 'CONNECTION_ENDPOINT_IDENTITY_CONFLICT' });
      expect(canonicalIdentity.applyCanonicalConnectionState).not.toHaveBeenCalled();
    });

    it('does not hydrate a same-id response across identity protocol versions', async () => {
      const connection = local(1);
      endpointMatches = [remote(connection.id, 2)];
      canonicalIdentity.isCanonicalMatchAtLeastAsFresh.mockReturnValueOnce(true);
      await service.applyCanonicalEndpointPrecheck(client as never, 'project-1', connection);
      expect(canonicalIdentity.applyCanonicalConnectionState).not.toHaveBeenCalled();
    });
  });

});
