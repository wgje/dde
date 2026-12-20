import { Injector, runInInjectionContext } from '@angular/core';
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from 'vitest';
import type { LaunchSnapshot } from './launch-snapshot.service';
import { AuthService } from './auth.service';
import { BootStageService } from './boot-stage.service';
import { HandoffCoordinatorService } from './handoff-coordinator.service';
import { StartupGateHandoffReadinessService } from './startup-gate-handoff-readiness.service';
import { TIMEOUT_CONFIG } from '../config/timeout.config';

describe('HandoffCoordinatorService', () => {
  let service: HandoffCoordinatorService;
  let bootStageMock: { markWorkspaceHandoffReady: ReturnType<typeof vi.fn> };
  let authMock: {
    currentUserId: ReturnType<typeof vi.fn>;
    captureAuthIdentityFence: ReturnType<typeof vi.fn>;
  };
  let gateReadinessMock: {
    canPublishHandoff: ReturnType<typeof vi.fn>;
    isPendingGatePresentation: Mock<() => boolean>;
    isLocalDecisionUndecided: ReturnType<typeof vi.fn>;
    isLocalDecisionFailed: ReturnType<typeof vi.fn>;
    markLazyLoadFailed: Mock<(ownerId: string | null, ownerFence?: string) => void>;
    subscribe: ReturnType<typeof vi.fn>;
    forceRelease: ReturnType<typeof vi.fn>;
  };
  let notifyGateReadiness: (() => void) | null;
  const launchSnapshot = (overrides: Partial<LaunchSnapshot> = {}): LaunchSnapshot => ({
    version: 2,
    savedAt: '2026-03-25T10:00:00.000Z',
    activeProjectId: 'p-1',
    lastActiveView: 'text',
    preferredView: 'text',
    resolvedLaunchView: 'text',
    routeIntent: { kind: 'project', projectId: 'p-1', taskId: null },
    mobileDegraded: false,
    degradeReason: null,
    theme: 'default',
    colorMode: 'light',
    projects: [],
    currentProject: null,
    ...overrides,
  });

  beforeEach(() => {
    vi.useFakeTimers();
    bootStageMock = {
      markWorkspaceHandoffReady: vi.fn(),
    };
    authMock = {
      currentUserId: vi.fn().mockReturnValue('user-1'),
      captureAuthIdentityFence: vi.fn().mockReturnValue('generation-1'),
    };
    notifyGateReadiness = null;
    gateReadinessMock = {
      canPublishHandoff: vi.fn().mockReturnValue(true),
      isPendingGatePresentation: vi.fn().mockReturnValue(false),
      isLocalDecisionUndecided: vi.fn().mockReturnValue(false),
      isLocalDecisionFailed: vi.fn().mockReturnValue(false),
      markLazyLoadFailed: vi.fn(() => {
        if (gateReadinessMock.isPendingGatePresentation()) {
          gateReadinessMock.canPublishHandoff.mockReturnValue(true);
          gateReadinessMock.isPendingGatePresentation.mockReturnValue(false);
          gateReadinessMock.isLocalDecisionUndecided.mockReturnValue(false);
          gateReadinessMock.isLocalDecisionFailed.mockReturnValue(false);
        } else {
          gateReadinessMock.canPublishHandoff.mockReturnValue(false);
          gateReadinessMock.isLocalDecisionUndecided.mockReturnValue(false);
          gateReadinessMock.isLocalDecisionFailed.mockReturnValue(true);
        }
        notifyGateReadiness?.();
      }),
      subscribe: vi.fn((listener: () => void) => {
        notifyGateReadiness = listener;
        return vi.fn();
      }),
      forceRelease: vi.fn(() => {
        gateReadinessMock.canPublishHandoff.mockReturnValue(true);
      }),
    };

    const injector = Injector.create({
      providers: [
        { provide: AuthService, useValue: authMock },
        { provide: BootStageService, useValue: bootStageMock },
        { provide: StartupGateHandoffReadinessService, useValue: gateReadinessMock },
      ],
    });

    service = runInInjectionContext(injector, () => new HandoffCoordinatorService());
  });

  afterEach(() => {
    vi.runOnlyPendingTimers();
    vi.useRealTimers();
    delete (window as Window & { __NANOFLOW_STARTUP_TRACE__?: unknown }).__NANOFLOW_STARTUP_TRACE__;
  });

  it('keeps an unresolved local catalog behind the loader past the safety timer', () => {
    const input = {
      routeUrl: '/',
      isMobile: true,
      hasProjects: false,
      activeProjectId: null,
      authConfigured: true,
      authRuntimeState: 'ready' as const,
      isCheckingSession: false,
      showLoginRequired: true,
      bootstrapFailed: false,
      snapshot: null,
      snapshotProjectsTrusted: false,
      startupProjectCatalogStage: 'unresolved' as const,
    };
    service.resolve(input);
    service.markLayoutStable();
    vi.advanceTimersByTime(500);
    expect(bootStageMock.markWorkspaceHandoffReady).not.toHaveBeenCalled();
    service.resolve({ ...input, startupProjectCatalogStage: 'resolved' });
    vi.advanceTimersByTime(16);
    expect(bootStageMock.markWorkspaceHandoffReady).toHaveBeenCalledTimes(1);
  });

  it('ignores a Text mount captured for an earlier owner identity fence', () => {
    const previousScope = service.captureStartupContentOwnerScope();
    authMock.captureAuthIdentityFence.mockReturnValue('replacement-fence');
    service.requireStartupContentView();
    service.markStartupContentViewPresented(previousScope);
    service.resolve({
      routeUrl: '/projects/p-1/text', isMobile: true, hasProjects: true,
      activeProjectId: 'p-1', authConfigured: true, authRuntimeState: 'ready',
      isCheckingSession: false, showLoginRequired: false, bootstrapFailed: false,
      snapshot: null, snapshotProjectsTrusted: false, requiresStartupContentView: true,
    });
    service.markLayoutStable();
    vi.advanceTimersByTime(500);
    expect(bootStageMock.markWorkspaceHandoffReady).not.toHaveBeenCalled();
    service.markStartupContentViewPresented(service.captureStartupContentOwnerScope());
    vi.advanceTimersByTime(16);
    expect(bootStageMock.markWorkspaceHandoffReady).toHaveBeenCalledTimes(1);
  });

  it('reports a Text mount that never settles before the outer page recovery deadline', () => {
    service.requireStartupContentView();
    service.markLayoutStable();
    vi.advanceTimersByTime(TIMEOUT_CONFIG.STANDARD + 301);
    expect(bootStageMock.markWorkspaceHandoffReady).toHaveBeenCalledTimes(1);
    expect(gateReadinessMock.markLazyLoadFailed).toHaveBeenCalled();
  });

  it('should stay pending until layout is marked stable', () => {
    const result = service.resolve({
      routeUrl: '/projects/p-1/task/t-9',
      isMobile: true,
      hasProjects: true,
      activeProjectId: 'p-1',
      authConfigured: false,
      authRuntimeState: 'ready',
      isCheckingSession: false,
      showLoginRequired: false,
      bootstrapFailed: false,
      snapshot: launchSnapshot({
        routeIntent: { kind: 'task', projectId: 'p-1', taskId: 't-9' },
        mobileDegraded: true,
        degradeReason: 'mobile-default-text',
      }),
      snapshotProjectsTrusted: true,
    });

    expect(result.kind).toBe('degraded-to-text');
    expect(result.degradeReason).toBe('mobile-default-text');
    vi.runAllTimers();
    expect(bootStageMock.markWorkspaceHandoffReady).not.toHaveBeenCalled();
  });

  it('should degrade startup mobile flow/task deep links to text before handoff once layout is stable', () => {
    service.markLayoutStable();

    const result = service.resolve({
      routeUrl: '/projects/p-1/task/t-9',
      isMobile: true,
      hasProjects: true,
      activeProjectId: 'p-1',
      authConfigured: false,
      authRuntimeState: 'ready',
      isCheckingSession: false,
      showLoginRequired: false,
      bootstrapFailed: false,
      snapshot: launchSnapshot({
        routeIntent: { kind: 'task', projectId: 'p-1', taskId: 't-9' },
        mobileDegraded: true,
        degradeReason: 'mobile-default-text',
      }),
      snapshotProjectsTrusted: true,
    });

    expect(result.kind).toBe('degraded-to-text');
    expect(result.degradeReason).toBe('mobile-default-text');
    vi.runAllTimers();
    expect(bootStageMock.markWorkspaceHandoffReady).toHaveBeenCalledTimes(1);
  });

  it('should keep startup desktop flow deep links as full handoff', () => {
    service.markLayoutStable();

    const result = service.resolve({
      routeUrl: '/projects/p-1/flow',
      isMobile: false,
      hasProjects: true,
      activeProjectId: 'p-1',
      authConfigured: false,
      authRuntimeState: 'ready',
      isCheckingSession: false,
      showLoginRequired: false,
      bootstrapFailed: false,
      snapshot: launchSnapshot({
        routeIntent: { kind: 'flow', projectId: 'p-1', taskId: null },
      }),
      snapshotProjectsTrusted: true,
    });

    expect(result.kind).toBe('full');
    expect(result.degradeReason).toBeNull();
  });

  it('should prefer explicit shortcut entry over snapshot deep-link restore', () => {
    service.markLayoutStable();

    const result = service.resolve({
      routeUrl: '/projects?entry=shortcut&intent=open-workspace',
      isMobile: false,
      hasProjects: true,
      activeProjectId: null,
      authConfigured: false,
      authRuntimeState: 'ready',
      isCheckingSession: false,
      showLoginRequired: false,
      bootstrapFailed: false,
      snapshot: launchSnapshot({
        routeIntent: { kind: 'task', projectId: 'p-1', taskId: 't-9' },
      }),
      snapshotProjectsTrusted: true,
    });

    expect(result.kind).toBe('full');
    expect(result.degradeReason).toBeNull();
  });

  it('should keep explicit twa entry as full handoff on mobile', () => {
    service.markLayoutStable();

    const result = service.resolve({
      routeUrl: '/projects/p-1/flow?entry=twa&intent=open-workspace',
      isMobile: true,
      hasProjects: true,
      activeProjectId: 'p-1',
      authConfigured: false,
      authRuntimeState: 'ready',
      isCheckingSession: false,
      showLoginRequired: false,
      bootstrapFailed: false,
      snapshot: launchSnapshot({
        routeIntent: { kind: 'flow', projectId: 'p-1', taskId: null },
        mobileDegraded: true,
        degradeReason: 'mobile-default-text',
      }),
      snapshotProjectsTrusted: true,
    });

    expect(result.kind).toBe('full');
    expect(result.degradeReason).toBeNull();
  });

  it('should include runtime platform details in the startup trace payload', () => {
    vi.stubGlobal('navigator', {
      userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/123.0.0.0 Mobile Safari/537.36',
      onLine: true,
    });

    Object.defineProperty(document, 'referrer', {
      configurable: true,
      value: 'android-app://app.nanoflow.twa/',
    });

    const matchMediaSpy = vi.fn((query: string) => ({
      matches: query === '(display-mode: standalone)',
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }));
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      value: matchMediaSpy,
    });

    service.markLayoutStable();
    service.resolve({
      routeUrl: '/projects?entry=twa&intent=open-workspace',
      isMobile: true,
      hasProjects: true,
      activeProjectId: 'p-1',
      authConfigured: false,
      authRuntimeState: 'ready',
      isCheckingSession: false,
      showLoginRequired: false,
      bootstrapFailed: false,
      snapshot: launchSnapshot(),
      snapshotProjectsTrusted: true,
    });

    const records = (
      window as Window & {
        __NANOFLOW_STARTUP_TRACE__?: Array<{ event: string; data?: Record<string, unknown> | null }>;
      }
    ).__NANOFLOW_STARTUP_TRACE__ ?? [];
    const trace = records.find(entry => entry.event === 'handoff.resolve');

    expect(trace?.data).toEqual(expect.objectContaining({
      runtimePlatform: 'twa-shell',
      runtimeOs: 'android',
      runtimeAndroidHostPackage: 'app.nanoflow.twa',
      runtimeDisplayModes: ['standalone'],
    }));
  });

  it('should fall back to empty-workspace when no local projects are available', () => {
    service.markLayoutStable();

    const result = service.resolve({
      routeUrl: '/projects',
      isMobile: true,
      hasProjects: false,
      activeProjectId: null,
      authConfigured: false,
      authRuntimeState: 'ready',
      isCheckingSession: false,
      showLoginRequired: false,
      bootstrapFailed: false,
      snapshot: null,
      snapshotProjectsTrusted: false,
    });

    expect(result.kind).toBe('empty-workspace');
  });

  it('should keep an unresolved local project catalog pending and release empty-workspace once resolved', () => {
    service.markLayoutStable();

    const input = {
      routeUrl: '/projects',
      isMobile: true,
      hasProjects: false,
      activeProjectId: null,
      authConfigured: false,
      authRuntimeState: 'ready' as const,
      isCheckingSession: false,
      showLoginRequired: false,
      bootstrapFailed: false,
      snapshot: null,
      snapshotProjectsTrusted: false,
    };

    expect(service.resolve({
      ...input,
      startupProjectCatalogStage: 'unresolved' as const,
    }).kind).toBe('pending');
    vi.advanceTimersByTime(299);
    expect(service.result().kind).toBe('pending');
    expect(bootStageMock.markWorkspaceHandoffReady).not.toHaveBeenCalled();

    expect(service.resolve({
      ...input,
      startupProjectCatalogStage: 'resolved' as const,
    }).kind).toBe('empty-workspace');
    vi.advanceTimersByTime(16);

    expect(bootStageMock.markWorkspaceHandoffReady).toHaveBeenCalledTimes(1);
  });

  it('waits for an unresolved local project catalog before publishing login-required', () => {
    service.markLayoutStable();
    const input = {
      routeUrl: '/',
      isMobile: false,
      hasProjects: false,
      activeProjectId: null,
      authConfigured: true,
      authRuntimeState: 'ready' as const,
      isCheckingSession: false,
      showLoginRequired: true,
      bootstrapFailed: false,
      snapshot: null,
      snapshotProjectsTrusted: false,
      startupProjectCatalogStage: 'resolved' as const,
    };

    expect(service.resolve({
      ...input,
      startupProjectCatalogStage: 'unresolved',
    }).kind).toBe('pending');
    vi.advanceTimersByTime(100);
    expect(bootStageMock.markWorkspaceHandoffReady).not.toHaveBeenCalled();

    expect(service.resolve(input).kind).toBe('login-required');
    vi.advanceTimersByTime(16);
    expect(bootStageMock.markWorkspaceHandoffReady).toHaveBeenCalledTimes(1);
  });

  it('bounds an unresolved local catalog with an explicit local recovery deadline', () => {
    service.markLayoutStable();
    expect(service.resolve({
      routeUrl: '/',
      isMobile: false,
      hasProjects: false,
      activeProjectId: null,
      authConfigured: true,
      authRuntimeState: 'ready',
      isCheckingSession: false,
      showLoginRequired: true,
      bootstrapFailed: false,
      snapshot: null,
      snapshotProjectsTrusted: false,
      startupProjectCatalogStage: 'unresolved',
    }).kind).toBe('pending');
    vi.advanceTimersByTime(299);
    expect(bootStageMock.markWorkspaceHandoffReady).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1);
    vi.advanceTimersByTime(TIMEOUT_CONFIG.STANDARD - 1);
    expect(bootStageMock.markWorkspaceHandoffReady).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    vi.advanceTimersByTime(1);

    expect(service.result()).toEqual({
      kind: 'full',
      degradeReason: 'startup-catalog-timeout',
    });
    expect(bootStageMock.markWorkspaceHandoffReady).toHaveBeenCalledTimes(1);
  });

  it('releases bootstrap failure without waiting for an unresolved local catalog', () => {
    service.markLayoutStable();

    const result = service.resolve({
      routeUrl: '/',
      isMobile: false,
      hasProjects: false,
      activeProjectId: null,
      authConfigured: true,
      authRuntimeState: 'ready',
      isCheckingSession: false,
      showLoginRequired: true,
      bootstrapFailed: true,
      snapshot: null,
      snapshotProjectsTrusted: false,
      startupProjectCatalogStage: 'unresolved',
    });
    vi.advanceTimersByTime(16);

    expect(result).toEqual({ kind: 'full', degradeReason: 'bootstrap-failed' });
    expect(bootStageMock.markWorkspaceHandoffReady).toHaveBeenCalledTimes(1);
  });

  it('does not wait for startup Text presentation when auth bootstrap fails', () => {
    service.markLayoutStable();

    const result = service.resolve({
      routeUrl: '/projects/p-1/text',
      isMobile: false,
      hasProjects: true,
      activeProjectId: 'p-1',
      authConfigured: true,
      authRuntimeState: 'failed',
      isCheckingSession: false,
      showLoginRequired: true,
      bootstrapFailed: true,
      snapshot: null,
      snapshotProjectsTrusted: false,
      startupProjectCatalogStage: 'resolved',
      requiresStartupContentView: true,
    });
    vi.advanceTimersByTime(16);

    expect(result).toEqual({ kind: 'full', degradeReason: 'bootstrap-failed' });
    expect(bootStageMock.markWorkspaceHandoffReady).toHaveBeenCalledTimes(1);
  });

  it('should expose login-required once auth is settled without a user', () => {
    service.markLayoutStable();

    const result = service.resolve({
      routeUrl: '/projects',
      isMobile: true,
      hasProjects: false,
      activeProjectId: null,
      authConfigured: true,
      authRuntimeState: 'ready',
      isCheckingSession: false,
      showLoginRequired: true,
      bootstrapFailed: false,
      snapshot: null,
      snapshotProjectsTrusted: false,
    });

    expect(result.kind).toBe('login-required');
  });

  it('should keep local workspace visible when login is required but projects are already restored', () => {
    service.markLayoutStable();

    const result = service.resolve({
      routeUrl: '/projects/p-1',
      isMobile: false,
      hasProjects: true,
      activeProjectId: 'p-1',
      authConfigured: true,
      authRuntimeState: 'ready',
      isCheckingSession: false,
      showLoginRequired: true,
      bootstrapFailed: false,
      snapshot: launchSnapshot(),
      snapshotProjectsTrusted: true,
    });

    expect(result.kind).toBe('full');
    expect(result.degradeReason).toBe('login-required-nonblocking');
  });

  it('should record timeout0 as handoff trigger source when microtask fallback fires', () => {
    service.markLayoutStable();
    service.resolve({
      routeUrl: '/projects',
      isMobile: false,
      hasProjects: true,
      activeProjectId: 'p-1',
      authConfigured: false,
      authRuntimeState: 'ready',
      isCheckingSession: false,
      showLoginRequired: false,
      bootstrapFailed: false,
      snapshot: launchSnapshot(),
      snapshotProjectsTrusted: true,
    });

    // microtask 先触发，但在 fake timers 下需用 setTimeout fallback
    vi.advanceTimersByTime(16);

    expect(
      (service as unknown as { handoffTriggerSource: () => string | null }).handoffTriggerSource()
    ).toBe('timeout0');
  });

  it('should wait for local Gate presentation readiness before publishing boot-stage handoff', () => {
    gateReadinessMock.canPublishHandoff.mockReturnValue(false);
    service.resolve({
      routeUrl: '/projects/p-1/text',
      isMobile: false,
      hasProjects: true,
      activeProjectId: 'p-1',
      authConfigured: true,
      authRuntimeState: 'ready',
      isCheckingSession: false,
      showLoginRequired: false,
      bootstrapFailed: false,
      snapshot: launchSnapshot(),
      snapshotProjectsTrusted: true,
    });

    service.markLayoutStable();
    vi.advanceTimersByTime(16);

    expect(bootStageMock.markWorkspaceHandoffReady).not.toHaveBeenCalled();
    expect(gateReadinessMock.subscribe).toHaveBeenCalledTimes(1);

    gateReadinessMock.canPublishHandoff.mockReturnValue(true);
    notifyGateReadiness?.();
    vi.advanceTimersByTime(16);

    expect(bootStageMock.markWorkspaceHandoffReady).toHaveBeenCalledTimes(1);
  });

  it('waits past the 300ms safety boundary for a local Gate decision and releases only after Gate presentation', () => {
    const localBootStage = { markWorkspaceHandoffReady: vi.fn() };
    const localAuth = {
      currentUserId: vi.fn().mockReturnValue('user-1'),
      captureAuthIdentityFence: vi.fn().mockReturnValue('generation-1'),
    };
    const injector = Injector.create({
      providers: [
        { provide: AuthService, useValue: localAuth },
        { provide: BootStageService, useValue: localBootStage },
        {
          provide: StartupGateHandoffReadinessService,
          useClass: StartupGateHandoffReadinessService,
        },
      ],
    });
    const realService = runInInjectionContext(
      injector,
      () => new HandoffCoordinatorService(),
    );
    const readiness = injector.get(StartupGateHandoffReadinessService);

    realService.resolve({
      routeUrl: '/projects/p-1/text',
      isMobile: false,
      hasProjects: true,
      activeProjectId: 'p-1',
      authConfigured: true,
      authRuntimeState: 'ready',
      isCheckingSession: true,
      showLoginRequired: false,
      bootstrapFailed: false,
      snapshot: launchSnapshot(),
      snapshotProjectsTrusted: true,
    });
    realService.markLayoutStable();
    vi.advanceTimersByTime(350);

    expect(localBootStage.markWorkspaceHandoffReady).not.toHaveBeenCalled();
    expect(realService.result()).toEqual({ kind: 'full', degradeReason: null });
    const trace = (window as Window & {
      __NANOFLOW_STARTUP_TRACE__?: Array<{
        event: string;
        data: Record<string, unknown> | null;
      }>;
    }).__NANOFLOW_STARTUP_TRACE__;
    const safetyCheck = [...(trace ?? [])]
      .reverse()
      .find(entry => entry.event === 'handoff.safety_check');
    expect(safetyCheck?.data).toMatchObject({
      ownerPresent: true,
      readinessPresent: true,
      pendingGatePresentation: false,
      localDecisionUndecided: true,
      localDecisionFailed: false,
      action: 'wait-undecided',
    });

    const generation = readiness.beginLocalDecision('user-1', 'user-1:generation-1');
    readiness.markLocalDecision('user-1', generation, 'pending');
    vi.advanceTimersByTime(350);

    expect(localBootStage.markWorkspaceHandoffReady).not.toHaveBeenCalled();

    const presentationToken = readiness.capturePresentationToken('user-1', 'user-1:generation-1');
    readiness.markGatePresented(presentationToken);
    vi.advanceTimersByTime(16);

    expect(localBootStage.markWorkspaceHandoffReady).toHaveBeenCalledTimes(1);
  });

  it('releases through a fresh bounded safety window after the startup Focus chunk fails', () => {
    gateReadinessMock.canPublishHandoff.mockReturnValue(false);
    gateReadinessMock.isLocalDecisionUndecided.mockReturnValue(true);
    service.resolve({
      routeUrl: '/projects/p-1/text',
      isMobile: false,
      hasProjects: true,
      activeProjectId: 'p-1',
      authConfigured: true,
      authRuntimeState: 'ready',
      isCheckingSession: true,
      showLoginRequired: false,
      bootstrapFailed: false,
      snapshot: launchSnapshot(),
      snapshotProjectsTrusted: true,
    });

    service.markLayoutStable();
    vi.advanceTimersByTime(350);

    expect(gateReadinessMock.forceRelease).not.toHaveBeenCalled();
    expect(bootStageMock.markWorkspaceHandoffReady).not.toHaveBeenCalled();

    gateReadinessMock.markLazyLoadFailed('user-1', 'user-1:generation-1');
    vi.advanceTimersByTime(299);

    expect(gateReadinessMock.forceRelease).not.toHaveBeenCalled();
    expect(bootStageMock.markWorkspaceHandoffReady).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1);

    expect(gateReadinessMock.forceRelease).toHaveBeenCalledWith(
      'user-1',
      'user-1:generation-1',
    );
    expect(bootStageMock.markWorkspaceHandoffReady).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1);

    expect(bootStageMock.markWorkspaceHandoffReady).toHaveBeenCalledTimes(1);
    expect(service.result()).toEqual({
      kind: 'full',
      degradeReason: 'handoff-safety-timeout',
    });
  });

  it('degrades with an explicit timeout when the local Gate decision never settles', () => {
    gateReadinessMock.canPublishHandoff.mockReturnValue(false);
    gateReadinessMock.isLocalDecisionUndecided.mockReturnValue(true);
    service.resolve({
      routeUrl: '/projects/p-1/text',
      isMobile: false,
      hasProjects: true,
      activeProjectId: 'p-1',
      authConfigured: true,
      authRuntimeState: 'ready',
      isCheckingSession: true,
      showLoginRequired: false,
      bootstrapFailed: false,
      snapshot: launchSnapshot(),
      snapshotProjectsTrusted: true,
    });

    service.markLayoutStable();
    vi.advanceTimersByTime(TIMEOUT_CONFIG.QUICK - 1);

    expect(gateReadinessMock.forceRelease).not.toHaveBeenCalled();
    expect(bootStageMock.markWorkspaceHandoffReady).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1);

    expect(gateReadinessMock.markLazyLoadFailed).toHaveBeenCalledWith(
      'user-1',
      'user-1:generation-1',
    );
    expect(gateReadinessMock.forceRelease).not.toHaveBeenCalled();
    expect(service.result()).toEqual({
      kind: 'full',
      degradeReason: 'local-probe-timeout',
    });
    const trace = (window as Window & {
      __NANOFLOW_STARTUP_TRACE__?: Array<{
        event: string;
        data: Record<string, unknown> | null;
      }>;
    }).__NANOFLOW_STARTUP_TRACE__;
    expect(trace).toContainEqual(expect.objectContaining({
      event: 'handoff.local_health_timeout',
      data: expect.objectContaining({
        pendingGatePresentation: false,
        localDecisionUndecided: true,
        timeoutMs: TIMEOUT_CONFIG.QUICK,
      }),
    }));

    vi.advanceTimersByTime(299);
    expect(gateReadinessMock.forceRelease).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);

    expect(gateReadinessMock.forceRelease).toHaveBeenCalledWith(
      'user-1',
      'user-1:generation-1',
    );
    expect(service.result()).toEqual({
      kind: 'full',
      degradeReason: 'local-probe-timeout',
    });

    vi.advanceTimersByTime(1);
    expect(bootStageMock.markWorkspaceHandoffReady).toHaveBeenCalledTimes(1);
  });

  it('degrades an unpresented pending Gate after the local health deadline', () => {
    gateReadinessMock.canPublishHandoff.mockReturnValue(false);
    gateReadinessMock.isPendingGatePresentation.mockReturnValue(true);
    service.resolve({
      routeUrl: '/projects/p-1/text',
      isMobile: false,
      hasProjects: true,
      activeProjectId: 'p-1',
      authConfigured: true,
      authRuntimeState: 'ready',
      isCheckingSession: false,
      showLoginRequired: false,
      bootstrapFailed: false,
      snapshot: launchSnapshot(),
      snapshotProjectsTrusted: true,
    });

    service.markLayoutStable();
    vi.advanceTimersByTime(TIMEOUT_CONFIG.QUICK - 1);
    expect(gateReadinessMock.forceRelease).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1);

    expect(gateReadinessMock.markLazyLoadFailed).toHaveBeenCalledWith(
      'user-1',
      'user-1:generation-1',
    );
    expect(service.result()).toEqual({
      kind: 'full',
      degradeReason: 'gate-presentation-timeout',
    });

    vi.advanceTimersByTime(16);
    expect(bootStageMock.markWorkspaceHandoffReady).toHaveBeenCalledTimes(1);
  });

  it('resets the local health deadline on owner change and never releases the new owner early', () => {
    gateReadinessMock.canPublishHandoff.mockReturnValue(false);
    gateReadinessMock.isLocalDecisionUndecided.mockReturnValue(true);
    service.resolve({
      routeUrl: '/projects/p-1/text',
      isMobile: false,
      hasProjects: true,
      activeProjectId: 'p-1',
      authConfigured: true,
      authRuntimeState: 'ready',
      isCheckingSession: false,
      showLoginRequired: false,
      bootstrapFailed: false,
      snapshot: launchSnapshot(),
      snapshotProjectsTrusted: true,
    });

    service.markLayoutStable();
    vi.advanceTimersByTime(TIMEOUT_CONFIG.QUICK - 1);
    authMock.currentUserId.mockReturnValue('user-2');
    authMock.captureAuthIdentityFence.mockReturnValue('generation-2');
    notifyGateReadiness?.();
    vi.advanceTimersByTime(1);

    expect(gateReadinessMock.forceRelease).not.toHaveBeenCalled();
    expect(bootStageMock.markWorkspaceHandoffReady).not.toHaveBeenCalled();

    vi.advanceTimersByTime(TIMEOUT_CONFIG.QUICK - 2);
    expect(gateReadinessMock.forceRelease).not.toHaveBeenCalled();
    expect(gateReadinessMock.markLazyLoadFailed).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1);

    expect(gateReadinessMock.markLazyLoadFailed).toHaveBeenCalledWith(
      'user-2',
      'user-2:generation-2',
    );
    expect(gateReadinessMock.forceRelease).not.toHaveBeenCalled();
    expect(service.result()).toEqual({
      kind: 'full',
      degradeReason: 'local-probe-timeout',
    });

    vi.advanceTimersByTime(299);
    expect(gateReadinessMock.forceRelease).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);

    expect(gateReadinessMock.forceRelease).toHaveBeenCalledWith(
      'user-2',
      'user-2:generation-2',
    );
  });

  it('keeps the loader closed while deferred Text content is pending and releases after mount', () => {
    service.resolve({
      routeUrl: '/projects/p-1/text',
      isMobile: false,
      hasProjects: true,
      activeProjectId: 'p-1',
      authConfigured: true,
      authRuntimeState: 'ready',
      isCheckingSession: false,
      showLoginRequired: false,
      bootstrapFailed: false,
      snapshot: launchSnapshot(),
      snapshotProjectsTrusted: true,
      requiresStartupContentView: true,
    });
    service.markLayoutStable();
    vi.advanceTimersByTime(350);

    expect(bootStageMock.markWorkspaceHandoffReady).not.toHaveBeenCalled();

    service.markStartupContentViewPresented();
    vi.advanceTimersByTime(16);

    expect(bootStageMock.markWorkspaceHandoffReady).toHaveBeenCalledTimes(1);
  });

  it('resets an unfulfilled startup content requirement when the catalog resolves empty', () => {
    service.markLayoutStable();
    expect(service.resolve({
      routeUrl: '/projects/p-1/text',
      isMobile: true,
      hasProjects: true,
      activeProjectId: 'p-1',
      authConfigured: false,
      authRuntimeState: 'ready',
      isCheckingSession: false,
      showLoginRequired: false,
      bootstrapFailed: false,
      snapshot: null,
      snapshotProjectsTrusted: false,
      startupProjectCatalogStage: 'resolved',
      requiresStartupContentView: true,
    }).kind).toBe('full');
    vi.advanceTimersByTime(350);
    expect(bootStageMock.markWorkspaceHandoffReady).not.toHaveBeenCalled();

    expect(service.resolve({
      routeUrl: '/projects',
      isMobile: true,
      hasProjects: false,
      activeProjectId: null,
      authConfigured: false,
      authRuntimeState: 'ready',
      isCheckingSession: false,
      showLoginRequired: false,
      bootstrapFailed: false,
      snapshot: null,
      snapshotProjectsTrusted: false,
      startupProjectCatalogStage: 'resolved',
      requiresStartupContentView: false,
    }).kind).toBe('empty-workspace');
    vi.advanceTimersByTime(16);

    expect(bootStageMock.markWorkspaceHandoffReady).toHaveBeenCalledTimes(1);
  });

  it('restarts safety and publishes handoff when content mounts without a resolve', () => {
    service.requireStartupContentView();
    service.markLayoutStable();
    vi.advanceTimersByTime(350);

    expect(service.result().kind).toBe('pending');
    expect(bootStageMock.markWorkspaceHandoffReady).not.toHaveBeenCalled();

    service.markStartupContentViewPresented();
    vi.advanceTimersByTime(299);
    expect(bootStageMock.markWorkspaceHandoffReady).not.toHaveBeenCalled();

    vi.advanceTimersByTime(17);

    expect(service.result()).toEqual({
      kind: 'full',
      degradeReason: 'handoff-safety-timeout',
    });
    expect(bootStageMock.markWorkspaceHandoffReady).toHaveBeenCalledTimes(1);
  });

  it('reports a missing Text chunk through the bounded local readiness path', () => {
    service.resolve({
      routeUrl: '/projects/p-1/text',
      isMobile: false,
      hasProjects: true,
      activeProjectId: 'p-1',
      authConfigured: true,
      authRuntimeState: 'ready',
      isCheckingSession: true,
      showLoginRequired: false,
      bootstrapFailed: false,
      snapshot: launchSnapshot(),
      snapshotProjectsTrusted: true,
      requiresStartupContentView: true,
    });
    service.markLayoutStable();
    vi.advanceTimersByTime(350);
    expect(bootStageMock.markWorkspaceHandoffReady).not.toHaveBeenCalled();

    service.reportStartupContentViewFailure();
    expect(gateReadinessMock.markLazyLoadFailed).toHaveBeenCalledWith(
      'user-1',
      'user-1:generation-1',
    );
    vi.advanceTimersByTime(350);

    expect(bootStageMock.markWorkspaceHandoffReady).toHaveBeenCalledTimes(1);
  });

  it('should keep the loader closed beyond 300ms while a locally pending Gate chunk is still loading', () => {
    gateReadinessMock.canPublishHandoff.mockReturnValue(false);
    gateReadinessMock.isPendingGatePresentation.mockReturnValue(true);
    service.resolve({
      routeUrl: '/projects/p-1/text',
      isMobile: false,
      hasProjects: true,
      activeProjectId: 'p-1',
      authConfigured: true,
      authRuntimeState: 'ready',
      isCheckingSession: false,
      showLoginRequired: false,
      bootstrapFailed: false,
      snapshot: launchSnapshot(),
      snapshotProjectsTrusted: true,
    });

    service.markLayoutStable();
    vi.advanceTimersByTime(350);

    expect(gateReadinessMock.forceRelease).not.toHaveBeenCalled();
    expect(bootStageMock.markWorkspaceHandoffReady).not.toHaveBeenCalled();

    gateReadinessMock.isPendingGatePresentation.mockReturnValue(false);
    gateReadinessMock.canPublishHandoff.mockReturnValue(true);
    notifyGateReadiness?.();
    vi.advanceTimersByTime(16);

    expect(bootStageMock.markWorkspaceHandoffReady).toHaveBeenCalledTimes(1);
  });

  it('should force-release the current Gate readiness token from the existing 300ms safety timer', () => {
    gateReadinessMock.canPublishHandoff.mockReturnValue(false);
    service.resolve({
      routeUrl: '/projects/p-1/text',
      isMobile: false,
      hasProjects: true,
      activeProjectId: 'p-1',
      authConfigured: true,
      authRuntimeState: 'ready',
      isCheckingSession: false,
      showLoginRequired: false,
      bootstrapFailed: false,
      snapshot: launchSnapshot(),
      snapshotProjectsTrusted: true,
    });

    service.markLayoutStable();
    vi.advanceTimersByTime(299);
    expect(gateReadinessMock.forceRelease).not.toHaveBeenCalled();
    expect(bootStageMock.markWorkspaceHandoffReady).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1);

    expect(gateReadinessMock.forceRelease).toHaveBeenCalledTimes(1);
    expect(gateReadinessMock.forceRelease).toHaveBeenCalledWith(
      'user-1',
      'user-1:generation-1',
    );
    vi.advanceTimersByTime(1);
    expect(bootStageMock.markWorkspaceHandoffReady).toHaveBeenCalledTimes(1);
  });

  it('should restart the safety window instead of releasing a new owner from an old timer', () => {
    gateReadinessMock.canPublishHandoff.mockReturnValue(false);
    service.resolve({
      routeUrl: '/projects/p-1/text',
      isMobile: false,
      hasProjects: true,
      activeProjectId: 'p-1',
      authConfigured: true,
      authRuntimeState: 'ready',
      isCheckingSession: false,
      showLoginRequired: false,
      bootstrapFailed: false,
      snapshot: launchSnapshot(),
      snapshotProjectsTrusted: true,
    });

    service.markLayoutStable();
    vi.advanceTimersByTime(150);
    authMock.currentUserId.mockReturnValue('user-2');
    authMock.captureAuthIdentityFence.mockReturnValue('generation-2');
    notifyGateReadiness?.();
    vi.advanceTimersByTime(150);

    expect(gateReadinessMock.forceRelease).not.toHaveBeenCalled();
    expect(bootStageMock.markWorkspaceHandoffReady).not.toHaveBeenCalled();

    vi.advanceTimersByTime(299);
    expect(gateReadinessMock.forceRelease).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);

    expect(gateReadinessMock.forceRelease).toHaveBeenCalledWith(
      'user-2',
      'user-2:generation-2',
    );
  });

  it('should degrade to project rail when target project is unavailable but local projects exist', () => {
    service.markLayoutStable();

    const result = service.resolve({
      routeUrl: '/projects/p-404/task/t-1',
      isMobile: false,
      hasProjects: true,
      activeProjectId: null,
      authConfigured: false,
      authRuntimeState: 'ready',
      isCheckingSession: false,
      showLoginRequired: false,
      bootstrapFailed: false,
      snapshot: launchSnapshot({
        routeIntent: { kind: 'task', projectId: 'p-404', taskId: 't-1' },
      }),
      snapshotProjectsTrusted: true,
    });

    expect(result.kind).toBe('degraded-to-project');
    expect(result.degradeReason).toBe('project-unavailable');
  });

  it('should ignore untrusted snapshot projects and keep login-required gating intact', () => {
    service.markLayoutStable();

    const result = service.resolve({
      routeUrl: '/projects',
      isMobile: true,
      hasProjects: false,
      activeProjectId: null,
      authConfigured: true,
      authRuntimeState: 'ready',
      isCheckingSession: false,
      showLoginRequired: true,
      bootstrapFailed: false,
      snapshot: launchSnapshot({
        projects: [
          {
            id: 'stale-project',
            name: 'Stale Project',
            description: '',
            updatedAt: null,
            taskCount: 0,
            openTaskCount: 0,
            recentTasks: [],
          },
        ],
      }),
      snapshotProjectsTrusted: false,
    });

    expect(result.kind).toBe('login-required');
  });
});
