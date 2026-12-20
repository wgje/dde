import { describe, expect, it, vi } from 'vitest';

import type {
  WorkspaceShellFocusSyncControllerHosts,
} from './workspace-shell-focus-sync-controllers.factory';
import { WorkspaceShellFocusSyncLazyHostController } from './workspace-shell-focus-sync-lazy-host.controller';

async function flushMicrotasks(): Promise<void> {
  for (let round = 0; round < 25; round += 1) {
    await Promise.resolve();
  }
}

describe('WorkspaceShellFocusSyncLazyHostController', () => {
  it('reports load failures with the owner scope captured when loading starts', async () => {
    const error = new Error('focus controller hosts chunk missing');
    const ownerScope = { ownerId: 'user-1', ownerFence: 'user-1:fence-1' };
    const captureStartupOwnerScope = vi.fn(() => ownerScope);
    const onStartupLazyLoadFailure = vi.fn();
    const warn = vi.fn();
    const controller = new WorkspaceShellFocusSyncLazyHostController({
      captureStartupOwnerScope,
      loadDelegate: vi.fn().mockRejectedValue(error),
      onStartupLazyLoadFailure,
      warn,
    });

    controller.run(() => undefined);
    await flushMicrotasks();

    expect(captureStartupOwnerScope).toHaveBeenCalledOnce();
    expect(onStartupLazyLoadFailure).toHaveBeenCalledWith(ownerScope);
    expect(warn).toHaveBeenCalledWith(
      'Focus sync controller lazy host 加载失败，已跳过本次操作',
      error,
    );
  });

  it('recaptures owner scope when auth arrives before reporting a failure', async () => {
    const error = new Error('focus controller hosts chunk missing');
    const ownerScope = { ownerId: 'user-1', ownerFence: 'user-1:fence-late' };
    const captureStartupOwnerScope = vi.fn()
      .mockReturnValueOnce(null)
      .mockReturnValue(ownerScope);
    const onStartupLazyLoadFailure = vi.fn();
    const controller = new WorkspaceShellFocusSyncLazyHostController({
      captureStartupOwnerScope,
      loadDelegate: vi.fn().mockRejectedValue(error),
      onStartupLazyLoadFailure,
      warn: vi.fn(),
    });

    controller.run(() => undefined);
    await flushMicrotasks();

    expect(captureStartupOwnerScope).toHaveBeenCalledTimes(2);
    expect(onStartupLazyLoadFailure).toHaveBeenCalledWith(ownerScope);
  });

  it('reports loaded action failures through the same startup callback', async () => {
    const error = new Error('focus probe setup failed');
    const ownerScope = { ownerId: 'user-1', ownerFence: 'user-1:fence-1' };
    const onStartupLazyLoadFailure = vi.fn();
    const controller = new WorkspaceShellFocusSyncLazyHostController({
      captureStartupOwnerScope: () => ownerScope,
      loadDelegate: vi.fn().mockResolvedValue({} as WorkspaceShellFocusSyncControllerHosts),
      onStartupLazyLoadFailure,
      warn: vi.fn(),
    });

    controller.run(() => {
      throw error;
    });
    await flushMicrotasks();

    expect(onStartupLazyLoadFailure).toHaveBeenCalledWith(ownerScope);
  });
});
