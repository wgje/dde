import type {
  WorkspaceShellFocusSyncControllers,
  WorkspaceShellFocusSyncControllersOptions,
} from './workspace-shell-focus-sync-controllers.factory';
import { WorkspaceShellLazyDelegateCallHostController } from './workspace-shell-lazy-delegate-call-host.controller';
import type {
  WorkspaceShellStartupLazyLoadOwnerScope,
} from './workspace-shell-mount-state.controller';

const FOCUS_SYNC_OPERATION_FAILURE_MESSAGE =
  'Focus sync controller lazy surface 加载失败，已跳过本次操作';
const FOCUS_SYNC_CLEANUP_FAILURE_MESSAGE =
  'Focus sync controller lazy surface 清理失败，已跳过';
const FOCUS_PROBE_LAZY_LOAD_SOURCE = 'focus-probe-controller-load';

export interface WorkspaceShellFocusSyncSurfaceLazyDelegateControllerOptions {
  createFocusSyncControllers?: (
    options: WorkspaceShellFocusSyncControllersOptions,
  ) => WorkspaceShellFocusSyncControllers;
  focusSyncOptions: WorkspaceShellFocusSyncControllersOptions;
  mountState: WorkspaceShellFocusSyncControllers['mountState'];
}

export class WorkspaceShellFocusSyncSurfaceLazyDelegateController {
  private readonly host: WorkspaceShellLazyDelegateCallHostController<
    WorkspaceShellFocusSyncControllers
  >;
  private failureOwnerScope:
    | WorkspaceShellStartupLazyLoadOwnerScope
    | null
    | undefined;

  constructor(
    private readonly options: WorkspaceShellFocusSyncSurfaceLazyDelegateControllerOptions,
  ) {
    this.host = new WorkspaceShellLazyDelegateCallHostController({
      createDelegate: () => this.createDelegate(options),
      loadFailureMessage: FOCUS_SYNC_OPERATION_FAILURE_MESSAGE,
      onActionFailure: () => this.reportStartupLazyLoadFailure(),
      onLoadFailure: () => this.reportStartupLazyLoadFailure(),
      teardownFailureMessage: FOCUS_SYNC_CLEANUP_FAILURE_MESSAGE,
      warn: options.focusSyncOptions.warn,
    });
  }

  get loadedDelegate(): WorkspaceShellFocusSyncControllers | null {
    return this.host.loadedDelegate;
  }

  run(
    action: (delegate: WorkspaceShellFocusSyncControllers) => void,
    failureMessage = FOCUS_SYNC_OPERATION_FAILURE_MESSAGE,
    loadFailureMessage = failureMessage,
  ): void {
    this.options.mountState.trackFocusProbeStartupSignals();
    this.host.run(action, failureMessage, loadFailureMessage);
  }

  runIfLoaded(
    action: (delegate: WorkspaceShellFocusSyncControllers) => void,
    failureMessage = FOCUS_SYNC_CLEANUP_FAILURE_MESSAGE,
  ): void {
    this.host.runIfLoaded(action, failureMessage);
  }

  call<TResult>(
    action: (
      delegate: WorkspaceShellFocusSyncControllers
    ) => TResult | Promise<TResult>,
    fallback: TResult,
    failureMessage = FOCUS_SYNC_OPERATION_FAILURE_MESSAGE,
    loadFailureMessage = failureMessage,
  ): Promise<TResult> {
    this.options.mountState.trackFocusProbeStartupSignals();
    return this.host.call(action, fallback, failureMessage, loadFailureMessage);
  }

  private async createDelegate(
    options: WorkspaceShellFocusSyncSurfaceLazyDelegateControllerOptions,
  ): Promise<WorkspaceShellFocusSyncControllers> {
    this.failureOwnerScope = typeof options.mountState.captureStartupOwnerScope === 'function'
      ? options.mountState.captureStartupOwnerScope() ?? undefined
      : undefined;
    if (options.createFocusSyncControllers) {
      return options.createFocusSyncControllers(options.focusSyncOptions);
    }

    const { createWorkspaceShellFocusSyncControllersWithMountState } =
      await import('./workspace-shell-focus-sync-controllers.factory');
    return createWorkspaceShellFocusSyncControllersWithMountState(
      options.focusSyncOptions,
      options.mountState,
    );
  }

  private reportStartupLazyLoadFailure(): void {
    const ownerScope = this.failureOwnerScope
      ?? (
        typeof this.options.mountState.captureStartupOwnerScope === 'function'
          ? this.options.mountState.captureStartupOwnerScope() ?? undefined
          : undefined
      );
    if (ownerScope === undefined) {
      this.options.mountState.reportStartupLazyLoadFailure(
        FOCUS_PROBE_LAZY_LOAD_SOURCE,
      );
      return;
    }

    this.options.mountState.reportStartupLazyLoadFailure(
      FOCUS_PROBE_LAZY_LOAD_SOURCE,
      ownerScope,
    );
  }
}
