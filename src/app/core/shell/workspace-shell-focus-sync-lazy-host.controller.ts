import type {
  WorkspaceShellFocusSyncControllerHosts,
} from './workspace-shell-focus-sync-controllers.factory';
import type {
  WorkspaceShellFocusSyncLazyHost,
} from './workspace-shell-focus-sync-delegates.factory';
import { WorkspaceShellLazyDelegateCallHostController } from './workspace-shell-lazy-delegate-call-host.controller';
import type {
  WorkspaceShellStartupLazyLoadOwnerScope,
} from './workspace-shell-mount-state.controller';

const FOCUS_SYNC_OPERATION_FAILURE_MESSAGE =
  'Focus sync controller lazy host 加载失败，已跳过本次操作';
const FOCUS_SYNC_CLEANUP_FAILURE_MESSAGE =
  'Focus sync controller lazy host 清理失败，已跳过';

export interface WorkspaceShellFocusSyncLazyHostControllerOptions {
  captureStartupOwnerScope?: () => WorkspaceShellStartupLazyLoadOwnerScope | null;
  loadDelegate: () => Promise<WorkspaceShellFocusSyncControllerHosts>;
  onStartupLazyLoadFailure?: (
    ownerScope?: WorkspaceShellStartupLazyLoadOwnerScope | null,
  ) => void;
  warn: (message: string, error: unknown) => void;
}

export class WorkspaceShellFocusSyncLazyHostController
implements WorkspaceShellFocusSyncLazyHost {
  private readonly host: WorkspaceShellLazyDelegateCallHostController<
    WorkspaceShellFocusSyncControllerHosts
  >;
  private failureOwnerScope:
    | WorkspaceShellStartupLazyLoadOwnerScope
    | null
    | undefined;

  constructor(
    private readonly options: WorkspaceShellFocusSyncLazyHostControllerOptions,
  ) {
    this.host = new WorkspaceShellLazyDelegateCallHostController({
      createDelegate: () => this.loadDelegate(),
      loadFailureMessage: FOCUS_SYNC_OPERATION_FAILURE_MESSAGE,
      onActionFailure: () => this.reportStartupLazyLoadFailure(),
      onLoadFailure: () => this.reportStartupLazyLoadFailure(),
      teardownFailureMessage: FOCUS_SYNC_CLEANUP_FAILURE_MESSAGE,
      warn: options.warn,
    });
  }

  get loadedDelegate(): WorkspaceShellFocusSyncControllerHosts | null {
    return this.host.loadedDelegate;
  }

  run(
    action: (delegate: WorkspaceShellFocusSyncControllerHosts) => void,
    failureMessage = FOCUS_SYNC_OPERATION_FAILURE_MESSAGE,
    loadFailureMessage = failureMessage,
  ): void {
    this.host.run(action, failureMessage, loadFailureMessage);
  }

  runIfLoaded(
    action: (delegate: WorkspaceShellFocusSyncControllerHosts) => void,
    failureMessage = FOCUS_SYNC_CLEANUP_FAILURE_MESSAGE,
  ): void {
    this.host.runIfLoaded(action, failureMessage);
  }

  call<TResult>(
    action: (
      delegate: WorkspaceShellFocusSyncControllerHosts
    ) => TResult | Promise<TResult>,
    fallback: TResult,
    failureMessage = FOCUS_SYNC_OPERATION_FAILURE_MESSAGE,
    loadFailureMessage = failureMessage,
  ): Promise<TResult> {
    return this.host.call(action, fallback, failureMessage, loadFailureMessage);
  }

  private loadDelegate(): Promise<WorkspaceShellFocusSyncControllerHosts> {
    this.failureOwnerScope =
      this.options.captureStartupOwnerScope?.() ?? undefined;
    return this.options.loadDelegate();
  }

  private reportStartupLazyLoadFailure(): void {
    const ownerScope = this.failureOwnerScope
      ?? this.options.captureStartupOwnerScope?.()
      ?? undefined;
    this.options.onStartupLazyLoadFailure?.(ownerScope);
  }
}
