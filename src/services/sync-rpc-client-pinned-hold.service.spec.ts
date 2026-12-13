import { describe, expect, it, vi } from 'vitest';
import { TestBed } from '@angular/core/testing';
import { SyncRpcClientService } from './sync-rpc-client.service';
import { SupabaseClientService } from './supabase-client.service';
import { LoggerService } from './logger.service';

function loggerStub() {
  const category = { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() };
  return { category: () => category };
}

interface WireCall {
  fn: string;
  args: Record<string, unknown>;
  authorization: string | null;
}

function fakeClient(session: { token: string; userId: string } | null, rpcData: unknown = { status: 'held' }) {
  const calls: WireCall[] = [];
  const client = {
    auth: {
      getSession: vi.fn(async () => ({
        data: {
          session: session
            ? { access_token: session.token, user: { id: session.userId } }
            : null,
        },
        error: null,
      })),
    },
    rpc: (fn: string, args: Record<string, unknown>) => {
      const call: WireCall = { fn, args, authorization: null };
      calls.push(call);
      const builder = {
        setHeader(name: string, value: string) {
          if (name.toLowerCase() === 'authorization') call.authorization = value;
          return builder;
        },
        then(resolve: (value: { data: unknown; error: unknown }) => unknown) {
          return Promise.resolve({ data: rpcData, error: null }).then(resolve);
        },
      };
      return builder;
    },
  };
  return { client, calls };
}

function build(overrides: { session?: { token: string; userId: string } | null; rpcData?: unknown } = {}) {
  const fake = fakeClient(overrides.session === undefined ? { token: 'token-a', userId: 'owner-a' } : overrides.session, overrides.rpcData);
  TestBed.configureTestingModule({
    providers: [
      SyncRpcClientService,
      { provide: LoggerService, useValue: loggerStub() },
      { provide: SupabaseClientService, useValue: { clientAsync: async () => fake.client } },
    ],
  });
  return { service: TestBed.inject(SyncRpcClientService), calls: fake.calls, client: fake.client };
}

describe('SyncRpcClientService owner-pinned attachment restore hold', () => {
  it('pins the resolved session token on exactly one acquire dispatch', async () => {
    const { service, calls } = build();
    await service.acquireAttachmentRestoreHoldPinned({
      ownerUserId: 'owner-a', runId: 'run-1', pageSize: 0, cursor: null,
      tasks: [{ id: 'task-1', projectId: 'project-1', attachments: [] }],
      isCurrent: () => true,
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.fn).toBe('acquire_attachment_restore_hold');
    expect(calls[0]?.authorization).toBe('Bearer token-a');
    expect(calls[0]?.args).toEqual({
      p_owner_id: 'owner-a', p_restore_run_id: 'run-1',
      p_tasks: [{ id: 'task-1', projectId: 'project-1', attachments: [] }],
    });
  });

  it('pins reader paging arguments and token', async () => {
    const { service, calls } = build({ rpcData: { status: 'holding', run_id: 'run-1', objects: [], object_count: 1, missing_count: 0, payload_digest: 'a'.repeat(64), has_more: false } });
    await service.readAttachmentRestoreHoldPinned({
      ownerUserId: 'owner-a', runId: 'run-1', pageSize: 100, cursor: '5', tasks: [], isCurrent: () => true,
    });
    expect(calls[0]?.fn).toBe('read_attachment_restore_hold');
    expect(calls[0]?.authorization).toBe('Bearer token-a');
    expect(calls[0]?.args).toEqual({ p_owner_id: 'owner-a', p_restore_run_id: 'run-1', p_page_size: 100, p_cursor: '5' });
  });

  it('dispatches nothing when isCurrent is false before the client resolves', async () => {
    const { service, calls } = build();
    await expect(service.acquireAttachmentRestoreHoldPinned({
      ownerUserId: 'owner-a', runId: 'run-1', pageSize: 0, cursor: null, tasks: [], isCurrent: () => false,
    })).rejects.toThrow(/identity changed/);
    expect(calls).toHaveLength(0);
  });

  it('dispatches nothing when the fence changes during client resolution', async () => {
    const { service, calls, client } = build();
    let allowed = true;
    const original = client.auth.getSession;
    client.auth.getSession = vi.fn(async () => { allowed = false; return await original(); });
    await expect(service.acquireAttachmentRestoreHoldPinned({
      ownerUserId: 'owner-a', runId: 'run-1', pageSize: 0, cursor: null, tasks: [], isCurrent: () => allowed,
    })).rejects.toThrow(/identity changed/);
    expect(calls).toHaveLength(0);
  });

  it('rejects a session whose owner differs from the captured owner', async () => {
    const { service, calls } = build({ session: { token: 'token-b', userId: 'owner-b' } });
    await expect(service.acquireAttachmentRestoreHoldPinned({
      ownerUserId: 'owner-a', runId: 'run-1', pageSize: 0, cursor: null, tasks: [], isCurrent: () => true,
    })).rejects.toThrow(/owner mismatch/);
    expect(calls).toHaveLength(0);
  });

  it('never sends a null/empty session token', async () => {
    const { service, calls } = build({ session: null });
    await expect(service.acquireAttachmentRestoreHoldPinned({
      ownerUserId: 'owner-a', runId: 'run-1', pageSize: 0, cursor: null, tasks: [], isCurrent: () => true,
    })).rejects.toThrow(/session unavailable/);
    expect(calls).toHaveLength(0);
  });
});

describe('SyncRpcClientService owner-pinned attachment restore hold release', () => {
  const digest = 'a'.repeat(64);

  it('pins release arguments and the resolved session token on exactly one dispatch', async () => {
    const { service, calls } = build({ rpcData: { status: 'released' } });
    await service.releaseAttachmentRestoreHoldPinned({
      ownerUserId: 'owner-a', runId: 'run-1', expectedDigest: digest, mode: 'published', isCurrent: () => true,
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.fn).toBe('release_attachment_restore_hold');
    expect(calls[0]?.authorization).toBe('Bearer token-a');
    expect(calls[0]?.args).toEqual({
      p_owner_id: 'owner-a', p_restore_run_id: 'run-1', p_expected_digest: digest, p_mode: 'published',
    });
  });

  it('carries an explicit settled mode through the pinned release wire', async () => {
    const { service, calls } = build({ rpcData: { status: 'released' } });
    await service.releaseAttachmentRestoreHoldPinned({
      ownerUserId: 'owner-a', runId: 'run-1', expectedDigest: digest, mode: 'settled', isCurrent: () => true,
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.args).toEqual({
      p_owner_id: 'owner-a', p_restore_run_id: 'run-1', p_expected_digest: digest, p_mode: 'settled',
    });
  });

  it('dispatches nothing when the release fence is stale', async () => {
    const { service, calls } = build();
    await expect(service.releaseAttachmentRestoreHoldPinned({
      ownerUserId: 'owner-a', runId: 'run-1', expectedDigest: digest, mode: 'abandoned', isCurrent: () => false,
    })).rejects.toThrow(/identity changed/);
    expect(calls).toHaveLength(0);
  });

  it('rejects a session owned by a different user before release dispatch', async () => {
    const { service, calls } = build({ session: { token: 'token-b', userId: 'owner-b' } });
    await expect(service.releaseAttachmentRestoreHoldPinned({
      ownerUserId: 'owner-a', runId: 'run-1', expectedDigest: digest, mode: 'abandoned', isCurrent: () => true,
    })).rejects.toThrow(/owner mismatch/);
    expect(calls).toHaveLength(0);
  });
});