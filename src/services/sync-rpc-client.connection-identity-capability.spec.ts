import { describe, expect, it, vi } from 'vitest';

import { buildService, installSyncRpcClientSpecEnv } from './sync-rpc-client.service.spec-context';

describe('SyncRpcClientService connection identity capability', () => {
  installSyncRpcClientSpecEnv();

  it('reads the owner-scoped capability through the controlled RPC receiver', async () => {
    const rpc = vi.fn(async () => ({
      data: { mode: 'dual', floor: 1, v2_write_allowed: true },
      error: null,
    }));
    const service = buildService(rpc as never);

    await expect(service.readConnectionIdentityCapability()).resolves.toEqual({
      mode: 'dual', floor: 1, v2WriteAllowed: true,
    });
    expect(rpc).toHaveBeenCalledWith('get_connection_identity_capability', undefined);
  });

  it('normalizes malformed capability payloads to legacy', async () => {
    const rpc = vi.fn(async () => ({ data: { mode: 'unknown', floor: 9 }, error: null }));
    const service = buildService(rpc as never);

    await expect(service.readConnectionIdentityCapability()).resolves.toEqual({
      mode: 'legacy', floor: 1, v2WriteAllowed: false,
    });
  });

  it('propagates capability transport errors so the caller can fail closed', async () => {
    const rpc = vi.fn(async () => ({ data: null, error: new Error('offline') }));
    const service = buildService(rpc as never);

    await expect(service.readConnectionIdentityCapability()).rejects.toThrow('offline');
  });
});