import { describe, expect, it, vi } from 'vitest';

import { WorkspaceShellAfterViewInitController } from './workspace-shell-after-view-init.controller';

describe('WorkspaceShellAfterViewInitController', () => {
  it('keeps mobile Text startup free of speculative Flow work', () => {
    const signalWorkspaceHandoffReady = vi.fn();
    const scheduleAggressivePrewarm = vi.fn();
    const controller = new WorkspaceShellAfterViewInitController({
      handoffReadiness: { signalWorkspaceHandoffReady },
      flowPrewarm: { scheduleAggressivePrewarm },
      isMobile: () => true,
    });
    controller.initialize();
    expect(signalWorkspaceHandoffReady).toHaveBeenCalledOnce();
    expect(scheduleAggressivePrewarm).not.toHaveBeenCalled();
  });

  it('signals workspace handoff readiness during after-view-init initialization', () => {
    const signalWorkspaceHandoffReady = vi.fn();
    const scheduleAggressivePrewarm = vi.fn();
    const controller = new WorkspaceShellAfterViewInitController({
      handoffReadiness: { signalWorkspaceHandoffReady },
      flowPrewarm: { scheduleAggressivePrewarm },
    });

    controller.initialize();

    expect(signalWorkspaceHandoffReady).toHaveBeenCalledTimes(1);
    expect(scheduleAggressivePrewarm).toHaveBeenCalledWith('workspace-after-view-init');
    expect(signalWorkspaceHandoffReady.mock.invocationCallOrder[0]).toBeLessThan(
      scheduleAggressivePrewarm.mock.invocationCallOrder[0],
    );
  });
});
