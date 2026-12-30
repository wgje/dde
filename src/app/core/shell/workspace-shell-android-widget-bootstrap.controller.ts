import type {
  AndroidWidgetBootstrapRequest,
  StartupEntryIntent,
} from '../../../utils/startup-entry-intent';
import type { RuntimePlatformSnapshot } from '../../../utils/runtime-platform';
import type { AndroidWidgetBootstrapCallbackResult } from '../../../services/widget-binding.service';
import {
  WorkspaceShellAndroidWidgetBootstrapCompletionController,
  type WorkspaceShellAndroidWidgetBootstrapCompleteResult,
} from './workspace-shell-android-widget-bootstrap-completion.controller';
import {
  WorkspaceShellAndroidWidgetBootstrapCaptureController,
} from './workspace-shell-android-widget-bootstrap-capture.controller';

export interface WorkspaceShellAndroidWidgetBootstrapControllerOptions {
  getPendingBootstrap: () => AndroidWidgetBootstrapRequest | null;
  setPendingBootstrap: (request: AndroidWidgetBootstrapRequest | null) => void;
  setDeferredStartupEntryIntent: (startupEntryIntent: StartupEntryIntent | null) => void;
  persistPendingBootstrap: (request: AndroidWidgetBootstrapRequest | null) => void;
  persistDeferredStartupEntryIntent: (startupEntryIntent: StartupEntryIntent | null) => void;
  consumeStartupEntryIntent: (onCleanupFailed?: () => void) => void;
  completeAndroidBootstrap: (
    request: AndroidWidgetBootstrapRequest,
  ) => Promise<WorkspaceShellAndroidWidgetBootstrapCompleteResult>;
  currentUserId: () => string | null;
  isSessionInitialized: () => boolean;
  navigateToCallback: (callback: AndroidWidgetBootstrapCallbackResult) => boolean | void;
  readRuntimePlatform: () => Pick<RuntimePlatformSnapshot, 'isAndroid' | 'isTwa'>;
  /** Live route source; when present, stale queued syncs never run query cleanup navigation. */
  routeUrl?: () => string | null;
  warn: (message: string, context?: unknown) => void;
  warningToast: (title: string, message: string) => void;
  onRetryableException?: (request: AndroidWidgetBootstrapRequest) => void;
  clearWarning?: () => void;
  completionController?: Pick<
    WorkspaceShellAndroidWidgetBootstrapCompletionController,
    'complete' | 'isInFlight'
  > & Partial<Pick<
    WorkspaceShellAndroidWidgetBootstrapCompletionController,
    'isAwaitingCallback' | 'clearAwaitingCallback'
  >>;
  captureController?: WorkspaceShellAndroidWidgetBootstrapCaptureSurface;
}

type WorkspaceShellAndroidWidgetBootstrapCaptureSurface = Pick<
  WorkspaceShellAndroidWidgetBootstrapCaptureController,
  'captureFromRoute' | 'clearCompletedBootstrapState'
> & {
  consumeCapturedStartupEntryIntent?: (currentRouteUrl?: string | null) => void;
  isCapturedRouteCurrent?: (currentRouteUrl: string | null) => boolean;
};

export class WorkspaceShellAndroidWidgetBootstrapController {
  private readonly captureController: WorkspaceShellAndroidWidgetBootstrapCaptureSurface;
  private readonly completionController: Pick<
    WorkspaceShellAndroidWidgetBootstrapCompletionController,
    'complete' | 'isInFlight'
  > & Partial<Pick<
    WorkspaceShellAndroidWidgetBootstrapCompletionController,
    'isAwaitingCallback' | 'clearAwaitingCallback'
  >>;

  constructor(private readonly options: WorkspaceShellAndroidWidgetBootstrapControllerOptions) {
    this.captureController = options.captureController
      ?? new WorkspaceShellAndroidWidgetBootstrapCaptureController({
        getPendingBootstrap: options.getPendingBootstrap,
        setPendingBootstrap: options.setPendingBootstrap,
        setDeferredStartupEntryIntent: options.setDeferredStartupEntryIntent,
        persistPendingBootstrap: options.persistPendingBootstrap,
        persistDeferredStartupEntryIntent: options.persistDeferredStartupEntryIntent,
        consumeStartupEntryIntent: options.consumeStartupEntryIntent,
        readRuntimePlatform: options.readRuntimePlatform,
        warn: options.warn,
      });
    this.completionController = options.completionController
      ?? new WorkspaceShellAndroidWidgetBootstrapCompletionController({
        completeAndroidBootstrap: options.completeAndroidBootstrap,
        currentUserId: options.currentUserId,
        isSessionInitialized: options.isSessionInitialized,
        navigateToCallback: options.navigateToCallback,
        settleBootstrapState: () => this.captureController.clearCompletedBootstrapState(),
        warn: options.warn,
        warningToast: options.warningToast,
        onRetryableException: options.onRetryableException,
        clearWarning: options.clearWarning,
      });
  }

  isInFlight(): boolean {
    return this.completionController.isInFlight();
  }

  /** True while a verified callback is waiting for its Android user gesture. */
  isAwaitingCallback(bootstrapRequest: AndroidWidgetBootstrapRequest): boolean {
    return this.completionController.isAwaitingCallback?.(bootstrapRequest) === true;
  }

  clearAwaitingCallback(): void {
    this.completionController.clearAwaitingCallback?.();
  }

  /** The user explicitly dismissed the pending callback: release the durable request. */
  settleCallbackHandoff(): void {
    this.clearAwaitingCallback();
    this.captureController.clearCompletedBootstrapState();
  }

  captureFromRoute(routeUrl: string | null): boolean {
    return this.captureController.captureFromRoute(routeUrl);
  }

  consumeCapturedStartupEntryIntent(): void {
    this.captureController.consumeCapturedStartupEntryIntent?.(this.options.routeUrl?.());
  }

  /** Fail-open when no route source is wired: custom capture surfaces keep the previous behaviour. */
  isCapturedRouteCurrent(): boolean {
    const currentRouteUrl = this.options.routeUrl?.();
    if (currentRouteUrl === undefined) return true;
    return this.captureController.isCapturedRouteCurrent?.(currentRouteUrl) ?? true;
  }

  complete(bootstrapRequest: AndroidWidgetBootstrapRequest): Promise<void> {
    return this.completionController.complete(bootstrapRequest);
  }
}
