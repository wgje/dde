import { WorkspaceShellLazyDelegateCallHostController } from './workspace-shell-lazy-delegate-call-host.controller';
import type {
  WorkspaceShellStartupLazyLoadOwnerScope,
} from './workspace-shell-mount-state.controller';
import {
  createWorkspaceShellSignalEffectsControllerLoader,
  type WorkspaceShellSignalEffectsControllerLoaderOptions,
} from './workspace-shell-signal-effects-controller-loader.factory';

const SIGNAL_EFFECTS_LOAD_FAILURE_MESSAGE =
  'Workspace shell signal effects lazy-load failed';
const SIGNAL_EFFECTS_SETUP_FAILURE_MESSAGE =
  'Workspace shell signal effects setup failed';
const SIGNAL_EFFECTS_TEARDOWN_FAILURE_MESSAGE =
  'Workspace shell signal effects teardown failed';

export interface WorkspaceShellSignalEffectsHostDelegate {
  setup(): void;
}

export interface WorkspaceShellSignalEffectsLazyLoadHostOptions
  extends WorkspaceShellSignalEffectsControllerLoaderOptions {
  captureStartupOwnerScope?: () => WorkspaceShellStartupLazyLoadOwnerScope | null;
  onSetupFailure?: (
    ownerScope?: WorkspaceShellStartupLazyLoadOwnerScope | null,
  ) => void;
  warn: (message: string, error: unknown) => void;
}

export class WorkspaceShellSignalEffectsLazyLoadHostController {
  private readonly host: WorkspaceShellLazyDelegateCallHostController<
    WorkspaceShellSignalEffectsHostDelegate
  >;
  private readonly loadSignalEffectsController: () => Promise<WorkspaceShellSignalEffectsHostDelegate>;
  private setupFailureOwnerScope:
    | WorkspaceShellStartupLazyLoadOwnerScope
    | null
    | undefined;
  private setupInFlight = false;
  private setupCompleted = false;
  private lifecycleGeneration = 0;
  private isTornDown = false;

  constructor(private readonly options: WorkspaceShellSignalEffectsLazyLoadHostOptions) {
    this.loadSignalEffectsController =
      createWorkspaceShellSignalEffectsControllerLoader(options);
    this.host = new WorkspaceShellLazyDelegateCallHostController({
      createDelegate: () => this.loadSignalEffectsController(),
      loadFailureMessage: SIGNAL_EFFECTS_LOAD_FAILURE_MESSAGE,
      onActionFailure: () => this.reportSetupFailure(),
      onLoadFailure: () => this.reportSetupFailure(),
      teardownFailureMessage: SIGNAL_EFFECTS_TEARDOWN_FAILURE_MESSAGE,
      warn: options.warn,
    });
  }

  setup(): void {
    if (this.isTornDown || this.setupInFlight || this.setupCompleted) {
      return;
    }

    const lifecycleGeneration = this.lifecycleGeneration;
    this.setupFailureOwnerScope =
      this.options.captureStartupOwnerScope?.() ?? undefined;
    this.setupInFlight = true;
    void this.host.call(
      controller => {
        if (!this.isLifecycleCurrent(lifecycleGeneration)) {
          return;
        }

        controller.setup();
        this.setupCompleted = true;
      },
      undefined,
      SIGNAL_EFFECTS_SETUP_FAILURE_MESSAGE,
      SIGNAL_EFFECTS_LOAD_FAILURE_MESSAGE,
    )
      .finally(() => {
        if (this.isLifecycleCurrent(lifecycleGeneration)) {
          this.setupInFlight = false;
        }
      });
  }

  teardown(): void {
    if (this.isTornDown) {
      return;
    }

    this.isTornDown = true;
    this.lifecycleGeneration += 1;
    this.setupInFlight = false;
    this.host.teardown();
  }

  private isLifecycleCurrent(lifecycleGeneration: number): boolean {
    return !this.isTornDown && this.lifecycleGeneration === lifecycleGeneration;
  }

  private reportSetupFailure(): void {
    if (this.isTornDown || !this.setupInFlight) {
      return;
    }

    const ownerScope = this.setupFailureOwnerScope
      ?? this.options.captureStartupOwnerScope?.()
      ?? undefined;
    this.options.onSetupFailure?.(ownerScope);
  }
}
