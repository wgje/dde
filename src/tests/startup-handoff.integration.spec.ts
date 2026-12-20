import { Injector, runInInjectionContext } from '@angular/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WorkspaceShellHandoffEffectController } from '../app/core/shell/workspace-shell-handoff-effect.controller';
import { AuthService } from '../services/auth.service';
import { BootStageService } from '../services/boot-stage.service';
import { HandoffCoordinatorService } from '../services/handoff-coordinator.service';
import { StartupGateHandoffReadinessService } from '../services/startup-gate-handoff-readiness.service';

describe('startup handoff integration', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  function createStartup() {
    const boot = { markWorkspaceHandoffReady: vi.fn() };
    const readiness = new StartupGateHandoffReadinessService();
    const injector = Injector.create({ providers: [
      { provide: AuthService, useValue: {
        currentUserId: () => 'owner',
        captureAuthIdentityFence: () => 'generation-1',
      } },
      { provide: BootStageService, useValue: boot },
      { provide: StartupGateHandoffReadinessService, useValue: readiness },
    ] });
    const coordinator = runInInjectionContext(injector, () => new HandoffCoordinatorService());
    const effect = new WorkspaceShellHandoffEffectController({
      isSnapshotHandoffEnabled: () => true,
      routeUrl: () => '/projects/project/text',
      isMobile: () => true,
      projects: () => [{ id: 'project' }],
      activeProjectId: () => 'project',
      startupProjectCatalogStage: () => 'resolved',
      trustedPrehydratedSnapshotVisible: () => false,
      startupLaunchSnapshot: () => null,
      authConfigured: () => true,
      authRuntimeState: () => 'ready',
      isCheckingSession: () => false,
      showLoginRequired: () => false,
      bootstrapFailed: () => false,
      resolveHandoff: input => coordinator.resolve(input),
      switchActiveProject: vi.fn(),
    });
    return { boot, readiness, coordinator, effect };
  }

  it('keeps the loader until Text and a locally pending Gate are both presented', () => {
    const { boot, readiness, coordinator, effect } = createStartup();
    const generation = readiness.beginLocalDecision('owner', 'owner:generation-1');
    effect.sync();
    coordinator.markLayoutStable();
    vi.advanceTimersByTime(400);
    expect(boot.markWorkspaceHandoffReady).not.toHaveBeenCalled();

    coordinator.markStartupContentViewPresented();
    readiness.markLocalDecision('owner', generation, 'pending');
    vi.advanceTimersByTime(400);
    expect(boot.markWorkspaceHandoffReady).not.toHaveBeenCalled();

    readiness.markGatePresented(readiness.capturePresentationToken('owner', 'owner:generation-1'));
    vi.advanceTimersByTime(16);
    expect(boot.markWorkspaceHandoffReady).toHaveBeenCalledTimes(1);

    effect.sync();
    coordinator.markLayoutStable();
    coordinator.markStartupContentViewPresented();
    vi.advanceTimersByTime(6000);
    expect(boot.markWorkspaceHandoffReady).toHaveBeenCalledTimes(1);
  });

  it('publishes a locally clear workspace once after the actual Text mount', () => {
    const { boot, readiness, coordinator, effect } = createStartup();
    const generation = readiness.beginLocalDecision('owner', 'owner:generation-1');
    readiness.markLocalDecision('owner', generation, 'clear');
    effect.sync();
    coordinator.markLayoutStable();
    vi.advanceTimersByTime(400);
    expect(boot.markWorkspaceHandoffReady).not.toHaveBeenCalled();
    coordinator.markStartupContentViewPresented();
    vi.advanceTimersByTime(16);
    expect(boot.markWorkspaceHandoffReady).toHaveBeenCalledTimes(1);
  });
});
