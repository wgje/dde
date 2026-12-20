import { effect, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WorkspaceShellLaunchSnapshotController } from './workspace-shell-launch-snapshot.controller';
import { WorkspaceShellSessionLaunchLazyDelegateController } from './workspace-shell-session-launch-lazy-delegate.controller';

function createReactiveSnapshot() {
  const activeProjectId = signal('project-1');
  const routeUrl = signal('/projects/project-1/text');
  const writeBlocked = signal(false);
  const schedulePersistDeferred = vi.fn();
  const cancelPendingPersist = vi.fn();
  const snapshot = new WorkspaceShellLaunchSnapshotController({
    isWriteBlocked: writeBlocked,
    isHintOnlyStartupPlaceholderVisible: () => false,
    cancelPendingPersist,
    projects: () => [],
    currentUserId: () => 'owner-1',
    isSessionInitialized: () => true,
    isCheckingSession: () => false,
    getPersistOwnerDuringAuthSettle: () => null,
    activeProjectId,
    activeView: () => 'text',
    routeUrl,
    isMobile: () => true,
    theme: () => 'default',
    readColorMode: () => 'system',
    schedulePersistDeferred,
  });
  const controller = new WorkspaceShellSessionLaunchLazyDelegateController({
    loadDelegate: async () => ({
      launchSnapshotController: snapshot,
      sessionTransition: { setupSessionHandlers: vi.fn(), cleanup: vi.fn() },
    }),
    warn: vi.fn(),
  });
  TestBed.configureTestingModule({});
  TestBed.runInInjectionContext(() => effect(() => controller.launchSnapshotController.sync()));
  return { activeProjectId, routeUrl, writeBlocked, schedulePersistDeferred, cancelPendingPersist };
}

async function expectPersistedProject(persist: ReturnType<typeof vi.fn>, projectId: string) {
  await vi.waitFor(() => {
    TestBed.flushEffects();
    expect(persist).toHaveBeenLastCalledWith([], expect.objectContaining({ activeProjectId: projectId }));
  });
}

afterEach(() => TestBed.resetTestingModule());

describe('WorkspaceShellSessionLaunchLazyDelegateController reactive snapshots', () => {
  it('persists the newly selected project after the delegate loads', async () => {
    const state = createReactiveSnapshot();
    await expectPersistedProject(state.schedulePersistDeferred, 'project-1');

    state.activeProjectId.set('project-2');
    state.routeUrl.set('/projects/project-2/text');

    await expectPersistedProject(state.schedulePersistDeferred, 'project-2');
    expect(state.schedulePersistDeferred).toHaveBeenLastCalledWith([], expect.objectContaining({
      routeUrl: '/projects/project-2/text',
    }));
  });

  it('cancels a pending snapshot when the owner write fence closes', async () => {
    const state = createReactiveSnapshot();
    await expectPersistedProject(state.schedulePersistDeferred, 'project-1');

    state.writeBlocked.set(true);

    await vi.waitFor(() => {
      TestBed.flushEffects();
      expect(state.cancelPendingPersist).toHaveBeenCalled();
    });
  });
});
