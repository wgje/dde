import { createWorkspaceShellDeferredController } from './workspace-shell-deferred-controller.helpers';
import type {
  WorkspaceShellSignalEffectsHostDelegate,
  WorkspaceShellSignalEffectsLazyLoadHostOptions,
} from './workspace-shell-signal-effects-lazy-load-host.controller';
import type {
  WorkspaceShellStartupLazyLoadOwnerScope,
} from './workspace-shell-mount-state.controller';
import {
  createWorkspaceShellSignalEffectsLazyLoadHostLoader,
} from './workspace-shell-signal-effects-lazy-load-host-loader.factory';

export interface WorkspaceShellSignalEffectsLazyLoadDelegate
  extends WorkspaceShellSignalEffectsHostDelegate {
  teardown(): void;
}

export interface WorkspaceShellSignalEffectsLazyLoadDelegateOptions
  extends WorkspaceShellSignalEffectsLazyLoadHostOptions {
  createSignalEffectsLazyLoadHost?: () => Promise<WorkspaceShellSignalEffectsLazyLoadDelegate>;
}

export function createWorkspaceShellSignalEffectsLazyLoadDelegate(
  options: WorkspaceShellSignalEffectsLazyLoadDelegateOptions,
): WorkspaceShellSignalEffectsLazyLoadDelegate {
  const loadSignalEffectsLazyLoadHost =
    createWorkspaceShellSignalEffectsLazyLoadHostLoader({
      createSignalEffectsLazyLoadHost: options.createSignalEffectsLazyLoadHost,
      options,
    });
  let loadFailureOwnerScope:
    | WorkspaceShellStartupLazyLoadOwnerScope
    | null
    | undefined;

  const reportOuterFailure = (): void => {
    const ownerScope = loadFailureOwnerScope
      ?? options.captureStartupOwnerScope?.()
      ?? undefined;
    options.onSetupFailure?.(ownerScope);
  };

  return createWorkspaceShellDeferredController<WorkspaceShellSignalEffectsLazyLoadDelegate>(
    () => {
      loadFailureOwnerScope =
        options.captureStartupOwnerScope?.() ?? undefined;
      return loadSignalEffectsLazyLoadHost();
    },
    {
      failureMessage: 'Workspace shell signal effects lazy-load host failed',
      onActionFailure: reportOuterFailure,
      onLoadFailure: reportOuterFailure,
      warn: options.warn,
    },
  );
}
