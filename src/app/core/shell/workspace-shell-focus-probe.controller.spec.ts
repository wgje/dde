import { describe, expect, it, vi } from 'vitest';

import {
  WorkspaceShellFocusProbeController,
  type WorkspaceShellFocusProbeControllerOptions,
} from './workspace-shell-focus-probe.controller';

function createController(
  overrides: Partial<WorkspaceShellFocusProbeControllerOptions> = {},
) {
  let enabled = true;
  let currentUserId: string | null = 'user-1';
  let ownerFence = 'provisional';
  const flushWidgetWorkspaceGateRecheck = vi.fn();
  const warmMobileProjectGateSnapshot = vi.fn();
  const flushPendingMobileProjectGateCheck = vi.fn();
  const initializeFocusStartupProbe = vi.fn();
  const controller = new WorkspaceShellFocusProbeController({
    isEnabled: () => enabled,
    currentUserId: () => currentUserId,
    ownerFence: () => ownerFence,
    flushWidgetWorkspaceGateRecheck,
    warmMobileProjectGateSnapshot,
    flushPendingMobileProjectGateCheck,
    initializeFocusStartupProbe,
    ...overrides,
  });

  return {
    controller,
    flushPendingMobileProjectGateCheck,
    flushWidgetWorkspaceGateRecheck,
    initializeFocusStartupProbe,
    setCurrentUserId: (userId: string | null) => {
      currentUserId = userId;
    },
    setEnabled: (value: boolean) => {
      enabled = value;
    },
    setOwnerFence: (value: string) => {
      ownerFence = value;
    },
    warmMobileProjectGateSnapshot,
  };
}

describe('WorkspaceShellFocusProbeController', () => {
  it('skips interactive probe hooks while disabled but initializes an explicit clear decision once', () => {
    const {
      controller,
      flushPendingMobileProjectGateCheck,
      flushWidgetWorkspaceGateRecheck,
      initializeFocusStartupProbe,
      setEnabled,
      warmMobileProjectGateSnapshot,
    } = createController();
    setEnabled(false);

    controller.sync();
    controller.sync();

    expect(flushWidgetWorkspaceGateRecheck).not.toHaveBeenCalled();
    expect(warmMobileProjectGateSnapshot).not.toHaveBeenCalled();
    expect(flushPendingMobileProjectGateCheck).not.toHaveBeenCalled();
    expect(initializeFocusStartupProbe).toHaveBeenCalledTimes(1);
  });

  it('initializes the local startup probe as soon as a trusted current user is available', () => {
    const {
      controller,
      flushPendingMobileProjectGateCheck,
      flushWidgetWorkspaceGateRecheck,
      initializeFocusStartupProbe,
      warmMobileProjectGateSnapshot,
    } = createController();

    controller.sync();

    expect(flushWidgetWorkspaceGateRecheck).toHaveBeenCalledTimes(2);
    expect(warmMobileProjectGateSnapshot).toHaveBeenCalledTimes(1);
    expect(flushPendingMobileProjectGateCheck).toHaveBeenCalledTimes(1);
    expect(initializeFocusStartupProbe).toHaveBeenCalledTimes(1);
  });

  it('initializes the focus startup probe once per confirmed user', () => {
    const { controller, flushWidgetWorkspaceGateRecheck, initializeFocusStartupProbe } = createController();

    controller.sync();
    controller.sync();

    expect(initializeFocusStartupProbe).toHaveBeenCalledTimes(1);
    expect(flushWidgetWorkspaceGateRecheck).toHaveBeenCalledTimes(3);
  });

  it('reruns the local probe when the same owner identity fence is confirmed', () => {
    const {
      controller,
      initializeFocusStartupProbe,
      setOwnerFence,
    } = createController();

    controller.sync();
    setOwnerFence('confirmed');
    controller.sync();

    expect(initializeFocusStartupProbe).toHaveBeenCalledTimes(2);
  });

  it('resets the startup probe once when an established owner clears', () => {
    const { controller, initializeFocusStartupProbe, setCurrentUserId } = createController();

    controller.sync();
    setCurrentUserId(null);
    controller.sync();
    controller.sync();
    setCurrentUserId('user-1');
    controller.sync();

    expect(initializeFocusStartupProbe).toHaveBeenCalledTimes(3);
  });

  it('does not reset an uninitialized startup probe before any owner appears', () => {
    const { controller, initializeFocusStartupProbe, setCurrentUserId } = createController();

    setCurrentUserId(null);
    controller.sync();
    controller.sync();

    expect(initializeFocusStartupProbe).not.toHaveBeenCalled();
  });

  it('initializes again when the confirmed user changes', () => {
    const { controller, initializeFocusStartupProbe, setCurrentUserId } = createController();

    controller.sync();
    setCurrentUserId('user-2');
    controller.sync();

    expect(initializeFocusStartupProbe).toHaveBeenCalledTimes(2);
  });
});
