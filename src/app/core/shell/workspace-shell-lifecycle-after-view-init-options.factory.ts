import type {
  WorkspaceShellAfterViewInitControllerOptions,
} from './workspace-shell-after-view-init.controller';

export type WorkspaceShellLifecycleAfterViewInitOptions = Omit<
  WorkspaceShellAfterViewInitControllerOptions,
  'flowPrewarm'
>;

export interface WorkspaceShellLifecycleAfterViewInitOptionsFactoryOptions {
  readonly uiState: { readonly isMobile: () => boolean };
  readonly handoffControllers: {
    readonly readiness:
      WorkspaceShellLifecycleAfterViewInitOptions['handoffReadiness'];
  };
}

export function createWorkspaceShellLifecycleAfterViewInitOptions(
  options: WorkspaceShellLifecycleAfterViewInitOptionsFactoryOptions,
): WorkspaceShellLifecycleAfterViewInitOptions {
  return {
    isMobile: options.uiState.isMobile,
    handoffReadiness: options.handoffControllers.readiness,
  };
}
