import { effect } from '@angular/core';

import { AuthService } from '../../../services/auth.service';
import { FocusStartupProbeService } from '../../../services/focus-startup-probe.service';
import { AppAuthCoordinatorService } from '../services/app-auth-coordinator.service';
import {
  createWorkspaceShellLifecycleDelegates,
  type WorkspaceShellLifecycleDelegates,
  type WorkspaceShellLifecycleDelegatesOptions,
} from './workspace-shell-lifecycle-delegates.factory';
import {
  createWorkspaceShellLifecycleAfterViewInitOptions,
  type WorkspaceShellLifecycleAfterViewInitOptionsFactoryOptions,
} from './workspace-shell-lifecycle-after-view-init-options.factory';
import {
  createWorkspaceShellLifecycleDestroyOptions,
  type WorkspaceShellLifecycleDestroyOptionsFactoryOptions,
} from './workspace-shell-lifecycle-destroy-options.factory';
import {
  createWorkspaceShellLifecycleNgOnInitOptions,
  type WorkspaceShellLifecycleNgOnInitOptions,
} from './workspace-shell-lifecycle-ng-on-init-options.factory';
import {
  createWorkspaceShellLifecycleStartupBootstrapOptions,
  type WorkspaceShellLifecycleStartupBootstrapFactoryOptions,
} from './workspace-shell-lifecycle-startup-bootstrap-options.factory';
import {
  createWorkspaceShellLifecycleStartupOptions,
  type WorkspaceShellLifecycleStartupOptionsFactoryOptions,
} from './workspace-shell-lifecycle-startup-options.factory';
import {
  createWorkspaceShellConflictHandlerController,
  type WorkspaceShellConflictHandlerFactoryOptions,
} from './workspace-shell-conflict-handler.factory';
import {
  createWorkspaceShellSidebarToggleEventController,
  type WorkspaceShellSidebarToggleEventFactoryOptions,
} from './workspace-shell-sidebar-toggle-event.factory';
import type {
  createWorkspaceShellHandoffControllers,
} from './workspace-shell-handoff-controllers.factory';
import { WorkspaceShellHandoffSignalEffectsController } from './workspace-shell-handoff-signal-effects.controller';
import { WorkspaceShellSignalEffectRegistrarController } from './workspace-shell-signal-effect-registrar.controller';

type WorkspaceShellLifecycleCriticalHandoffControllers =
  ReturnType<typeof createWorkspaceShellHandoffControllers>;

type WorkspaceShellLifecycleSurfaceToolControllers =
  WorkspaceShellLifecycleDestroyOptionsFactoryOptions['toolControllers'] & {
    readonly sidebarToolsLazyLoad:
      WorkspaceShellLifecycleNgOnInitOptions['sidebarToolsLazyLoad'];
  };

type WorkspaceShellLifecycleCriticalFeatureFlags = Extract<
  WorkspaceShellLifecycleNgOnInitOptions['criticalFeatureFlags'],
  { toast: unknown }
>;

export type WorkspaceShellLifecycleSurfaceOptions<TModalCallbacks = unknown> =
  WorkspaceShellLifecycleStartupOptionsFactoryOptions
  & Pick<
    WorkspaceShellConflictHandlerFactoryOptions,
    'modalCoord' | 'syncCoordinator' | 'warn'
  >
  & Omit<
    WorkspaceShellLifecycleStartupBootstrapFactoryOptions<TModalCallbacks>,
    'conflictHandler' | 'isMobile' | 'isSidebarOpen' | 'sidebarToggleEvent'
  >
  & WorkspaceShellLifecycleAfterViewInitOptionsFactoryOptions
  & Omit<
    WorkspaceShellLifecycleNgOnInitOptions,
    | 'criticalFeatureFlags'
    | 'focusMountIntent'
    | 'mobileFocusGate'
    | 'routeSyncController'
    | 'sidebarToolsLazyLoad'
  >
  & Omit<
    WorkspaceShellLifecycleDestroyOptionsFactoryOptions,
    'syncPulseLifecycle' | 'toolControllers'
  >
  & {
    readonly uiState: {
      readonly isMobile:
        WorkspaceShellLifecycleStartupBootstrapFactoryOptions<TModalCallbacks>['isMobile'];
      readonly sidebarOpen:
      WorkspaceShellLifecycleStartupBootstrapFactoryOptions<TModalCallbacks>['isSidebarOpen']
      & WorkspaceShellSidebarToggleEventFactoryOptions['isSidebarOpen'];
    };
    readonly routing: {
      readonly routeSyncController:
        WorkspaceShellLifecycleNgOnInitOptions['routeSyncController'];
    };
    readonly focusSyncControllers: {
      readonly focusMountIntent:
        WorkspaceShellLifecycleNgOnInitOptions['focusMountIntent'];
      readonly mobileFocusGate:
        WorkspaceShellLifecycleNgOnInitOptions['mobileFocusGate'];
      readonly syncPulseLifecycle:
        WorkspaceShellLifecycleDestroyOptionsFactoryOptions['syncPulseLifecycle'];
    };
    readonly toast:
      WorkspaceShellLifecycleCriticalFeatureFlags['toast'];
    readonly toolControllers: WorkspaceShellLifecycleSurfaceToolControllers;
    readonly createSidebarToggleEventController?: (
      options: WorkspaceShellSidebarToggleEventFactoryOptions,
    ) => ReturnType<typeof createWorkspaceShellSidebarToggleEventController>;
    readonly handoffControllers: WorkspaceShellLifecycleCriticalHandoffControllers;
    readonly bootStage?: { isWorkspaceHandoffReady(): boolean };
    readonly registerEffect?: (callback: () => void) => void;
    readonly createLifecycleDelegates?: (
      options: WorkspaceShellLifecycleDelegatesOptions<TModalCallbacks>,
    ) => WorkspaceShellLifecycleDelegates<TModalCallbacks>;
  };

export function createWorkspaceShellLifecycleSurface<TModalCallbacks>(
  options: WorkspaceShellLifecycleSurfaceOptions<TModalCallbacks>,
): WorkspaceShellLifecycleDelegates<TModalCallbacks> {
  const createLifecycleDelegates =
    options.createLifecycleDelegates ?? createWorkspaceShellLifecycleDelegates;
  registerCriticalHandoffEffects(options);
  const createSidebarToggleEventController =
    options.createSidebarToggleEventController
    ?? createWorkspaceShellSidebarToggleEventController;
  const sidebarToggleEvent = createSidebarToggleEventController({
    isSidebarOpen: options.uiState.sidebarOpen,
  });
  const conflictHandler = createWorkspaceShellConflictHandlerController({
    syncCoordinator: options.syncCoordinator,
    modalCoord: options.modalCoord,
    warn: options.warn,
  });

  return createLifecycleDelegates({
    ...createWorkspaceShellLifecycleStartupOptions(options),
    afterViewInit: createWorkspaceShellLifecycleAfterViewInitOptions(options),
    destroyController: createWorkspaceShellLifecycleDestroyOptions({
      ...options,
      syncPulseLifecycle: options.focusSyncControllers.syncPulseLifecycle,
    }),
    ngOnInitStartup: createWorkspaceShellLifecycleNgOnInitOptions({
      ...options,
      criticalFeatureFlags: {
        toast: options.toast,
        warn: options.warn,
      },
      focusMountIntent: options.focusSyncControllers.focusMountIntent,
      mobileFocusGate: options.focusSyncControllers.mobileFocusGate,
      routeSyncController: options.routing.routeSyncController,
      sidebarToolsLazyLoad: options.toolControllers.sidebarToolsLazyLoad,
    }),
    startupBootstrap:
      createWorkspaceShellLifecycleStartupBootstrapOptions({
        ...options,
        isMobile: options.uiState.isMobile,
        isSidebarOpen: options.uiState.sidebarOpen,
        conflictHandler,
        sidebarToggleEvent,
      }),
  });
}

function registerCriticalHandoffEffects<TModalCallbacks>(
  options: WorkspaceShellLifecycleSurfaceOptions<TModalCallbacks>,
): void {
  const handoffEffect = options.handoffControllers.effect;
  const bootStage = options.bootStage;
  const injector = options.injector;
  const registerEffect = options.registerEffect ?? (
    injector
      ? callback => {
        effect(callback, { injector });
      }
      : null
  );
  if (!handoffEffect || !bootStage || !registerEffect) {
    return;
  }

  const effectRegistrar = new WorkspaceShellSignalEffectRegistrarController({
    registerEffect,
    onEffectError: (effectName, error) => {
      options.warn('Workspace shell signal effect 执行失败', {
        effect: effectName,
        error,
      });
    },
    onAsyncEffectError: (effectName, error) => {
      options.warn('Workspace shell signal effect 异步执行失败', {
        effect: effectName,
        error,
      });
    },
  });
  new WorkspaceShellHandoffSignalEffectsController({
    effectRegistrar,
    handoffEffect,
    isWorkspaceHandoffReady: () => bootStage.isWorkspaceHandoffReady(),
    commitWorkspaceHandoff: () =>
      options.handoffControllers.readiness.commitWorkspaceHandoffIfReady(),
  }).setup();

  registerStartupFocusGateEffect(options, effectRegistrar);
}

function registerStartupFocusGateEffect<TModalCallbacks>(
  options: WorkspaceShellLifecycleSurfaceOptions<TModalCallbacks>,
  effectRegistrar: WorkspaceShellSignalEffectRegistrarController,
): void {
  const authService = options.injector?.get(AuthService);
  const appAuthCoordinator = options.injector?.get(AppAuthCoordinatorService);
  const focusStartupProbe = options.injector?.get(FocusStartupProbeService);
  if (!authService || !appAuthCoordinator || !focusStartupProbe) {
    return;
  }

  effectRegistrar.register('startup-focus-gate', () => {
    authService.currentUserId();
    authService.sessionInitialized();
    authService.runtimeState();
    authService.captureAuthIdentityFence();
    appAuthCoordinator.isCheckingSession();
    appAuthCoordinator.isAuthLoading();

    // The probe service owns idempotent no-owner reset. Skipping this call for a
    // null user would leave the previous owner's daily automatic decision cached.
    focusStartupProbe.initialize();
  });
}
