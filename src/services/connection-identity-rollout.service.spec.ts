import { Injector } from '@angular/core';
import { describe, expect, it, vi } from 'vitest';

import { AuthService } from './auth.service';
import { ConnectionIdentityCapabilityService } from './connection-identity-rollout.service';
import { LoggerService } from './logger.service';
import { SyncRpcClientService } from './sync-rpc-client.service';

function createHarness(input: {
  ownerId?: string | null;
  hint?: string | null;
  authFence?: string;
  capability?: unknown;
  error?: unknown;
}) {
  const auth = {
    currentUserId: vi.fn(() => input.ownerId === undefined ? 'owner-1' : input.ownerId),
    peekPersistedOwnerHint: vi.fn(() => input.hint ?? null),
    captureAuthIdentityFence: vi.fn(() => input.authFence ?? 'fence-owner-1'),
  };
  const readConnectionIdentityCapability = vi.fn(async () => {
    if (input.error) throw input.error;
    return input.capability ?? { mode: 'legacy', floor: 1, v2WriteAllowed: false };
  });
  const injector = Injector.create({
    providers: [
      { provide: ConnectionIdentityCapabilityService, useClass: ConnectionIdentityCapabilityService },
      { provide: AuthService, useValue: auth },
      { provide: SyncRpcClientService, useValue: { readConnectionIdentityCapability } },
      {
        provide: LoggerService,
        useValue: {
          category: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
        },
      },
    ],
  });
  return {
    service: injector.get(ConnectionIdentityCapabilityService),
    auth,
    readConnectionIdentityCapability,
  };
}

describe('ConnectionIdentityCapabilityService', () => {
  it('returns v1 until a fresh explicit dual/hard capability has been read', async () => {
    const { service } = createHarness({
      capability: { mode: 'dual', floor: 1, v2WriteAllowed: true },
    });

    expect(service.currentWriteVersion()).toBe(1);
    await service.warm();

    expect(service.currentWriteVersion()).toBe(2);
  });

  it.each([
    ['legacy', { mode: 'legacy', floor: 1, v2WriteAllowed: false }],
    ['missing permission', { mode: 'dual', floor: 1, v2WriteAllowed: false }],
    ['malformed mode', { mode: 'unknown', floor: 1, v2WriteAllowed: true }],
  ])('fails closed to v1 for %s', async (_label, capability) => {
    const { service } = createHarness({ capability });

    await service.warm();

    expect(service.currentWriteVersion()).toBe(1);
  });

  it('fails closed to v1 when the capability read errors', async () => {
    const { service } = createHarness({ error: new Error('offline') });

    await service.warm();

    expect(service.currentWriteVersion()).toBe(1);
  });

  it('does not reuse a prior owner capability after owner change', async () => {
    const { service, auth } = createHarness({
      capability: { mode: 'dual', floor: 1, v2WriteAllowed: true },
    });
    await service.warm();
    expect(service.currentWriteVersion()).toBe(2);

    auth.currentUserId.mockReturnValue('owner-2');
    auth.captureAuthIdentityFence.mockReturnValue('fence-owner-2');

    expect(service.currentWriteVersion()).toBe(1);
  });

  it('invalidates cache and in-flight identity across A -> B -> A', async () => {
    const { service, auth, readConnectionIdentityCapability } = createHarness({
      authFence: 'fence-a-1',
      capability: { mode: 'dual', floor: 1, v2WriteAllowed: true },
    });
    await service.warm();
    expect(service.currentWriteVersion()).toBe(2);

    auth.currentUserId.mockReturnValue('owner-b');
    auth.captureAuthIdentityFence.mockReturnValue('fence-b-1');
    expect(service.currentWriteVersion()).toBe(1);

    auth.currentUserId.mockReturnValue('owner-1');
    auth.captureAuthIdentityFence.mockReturnValue('fence-a-2');
    expect(service.currentWriteVersion()).toBe(1);
    expect(readConnectionIdentityCapability.mock.calls.length).toBeGreaterThanOrEqual(2);
  });

  it('does not authorize v2 from a persisted owner hint without a live session', () => {
    const { service, readConnectionIdentityCapability } = createHarness({
      ownerId: null,
      hint: 'owner-1',
      capability: { mode: 'dual', floor: 1, v2WriteAllowed: true },
    });

    expect(service.currentWriteVersion()).toBe(1);
    expect(readConnectionIdentityCapability).not.toHaveBeenCalled();
  });

  it('keeps offline local editing on v1 without reading the remote capability', () => {
    const { service, readConnectionIdentityCapability } = createHarness({
      ownerId: 'local-user',
      capability: { mode: 'dual', floor: 1, v2WriteAllowed: true },
    });

    expect(service.currentWriteVersion()).toBe(1);
    expect(readConnectionIdentityCapability).not.toHaveBeenCalled();
  });
});