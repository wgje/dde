import { describe, expect, it, vi } from 'vitest';

import type { WorkspaceShellMountStateController } from './workspace-shell-mount-state.controller';
import type {
  WorkspaceShellFocusSyncControllers,
  WorkspaceShellFocusSyncControllersOptions,
} from './workspace-shell-focus-sync-controllers.factory';
import { WorkspaceShellFocusSyncSurfaceLazyDelegateController } from './workspace-shell-focus-sync-surface-lazy-delegate.controller';

async function flushMicrotasks(): Promise<void> {
  for (let round = 0; round < 25; round += 1) {
    await Promise.resolve();
  }
}

function createMountState() {
  return {
    trackFocusProbeStartupSignals: vi.fn(),
    reportStartupLazyLoadFailure: vi.fn(),
  } as unknown as WorkspaceShellMountStateController;
}

function createController(overrides: {
  captureStartupOwnerScope?: () => { ownerId: string; ownerFence: string } | null;
  createFocusSyncControllers?: () => WorkspaceShellFocusSyncControllers;
} = {}) {
  const mountState = createMountState();
  if (overrides.captureStartupOwnerScope) {
    Object.assign(mountState, {
      captureStartupOwnerScope: vi.fn(overrides.captureStartupOwnerScope),
    });
  }
  const warn = vi.fn();
  const focusSyncOptions = { warn } as unknown as WorkspaceShellFocusSyncControllersOptions;
  const controller = new WorkspaceShellFocusSyncSurfaceLazyDelegateController({
    focusSyncOptions,
    mountState,
    createFocusSyncControllers: overrides.createFocusSyncControllers,
  });
  return { controller, mountState, warn };
}

describe('WorkspaceShellFocusSyncSurfaceLazyDelegateController', () => {
  it('tracks startup signals and reports a lazy controller import failure', async () => {
    const error = new Error('focus controller chunk missing');
    const { controller, mountState, warn } = createController({
      createFocusSyncControllers: vi.fn(() => {
        throw error;
      }),
    });

    controller.run(() => undefined);
    await flushMicrotasks();

    expect(mountState.trackFocusProbeStartupSignals).toHaveBeenCalledTimes(1);
    expect(mountState.reportStartupLazyLoadFailure).toHaveBeenCalledWith(
      'focus-probe-controller-load',
    );
    expect(warn).toHaveBeenCalledWith(
      'Focus sync controller lazy surface 加载失败，已跳过本次操作',
      error,
    );
  });

  it('reports a loaded focus controller action failure', async () => {
    const error = new Error('focus controller action failed');
    const controllers = {} as WorkspaceShellFocusSyncControllers;
    const { controller, mountState } = createController({
      createFocusSyncControllers: vi.fn(() => controllers),
    });

    controller.run(() => {
      throw error;
    });
    await flushMicrotasks();

    expect(mountState.reportStartupLazyLoadFailure).toHaveBeenCalledWith(
      'focus-probe-controller-load',
    );
  });

  it('reports the owner scope captured when the focus surface starts loading', async () => {
    const error = new Error('focus controller chunk missing');
    const ownerScope = { ownerId: 'user-1', ownerFence: 'user-1:fence-1' };
    const { controller, mountState } = createController({
      captureStartupOwnerScope: () => ownerScope,
      createFocusSyncControllers: vi.fn(() => {
        throw error;
      }),
    });

    controller.run(() => undefined);
    await flushMicrotasks();

    expect(mountState.reportStartupLazyLoadFailure).toHaveBeenCalledWith(
      'focus-probe-controller-load',
      ownerScope,
    );
  });

  it('recaptures owner scope when auth confirms the owner before a load rejection', async () => {
    const error = new Error('focus controller chunk missing after owner confirmation');
    const ownerScope = { ownerId: 'user-1', ownerFence: 'user-1:fence-late' };
    const captureStartupOwnerScope = vi.fn()
      .mockReturnValueOnce(null)
      .mockReturnValue(ownerScope);
    const { controller, mountState } = createController({
      captureStartupOwnerScope,
      createFocusSyncControllers: vi.fn(() => {
        throw error;
      }),
    });

    controller.run(() => undefined);
    await flushMicrotasks();

    expect(captureStartupOwnerScope).toHaveBeenCalledTimes(2);
    expect(mountState.reportStartupLazyLoadFailure).toHaveBeenCalledWith(
      'focus-probe-controller-load',
      ownerScope,
    );
  });

  it('does not report failure after a successful focus controller action', async () => {
    const controllers = {} as WorkspaceShellFocusSyncControllers;
    const action = vi.fn();
    const { controller, mountState } = createController({
      createFocusSyncControllers: vi.fn(() => controllers),
    });

    controller.run(action);
    await flushMicrotasks();

    expect(mountState.trackFocusProbeStartupSignals).toHaveBeenCalledTimes(1);
    expect(action).toHaveBeenCalledWith(controllers);
    expect(mountState.reportStartupLazyLoadFailure).not.toHaveBeenCalled();
  });
});
