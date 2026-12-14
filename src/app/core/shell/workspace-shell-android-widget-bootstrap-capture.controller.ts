import type {
  AndroidWidgetBootstrapRequest,
  StartupEntryIntent,
} from '../../../utils/startup-entry-intent';
import type { RuntimePlatformSnapshot } from '../../../utils/runtime-platform';
import {
  buildAndroidWidgetBootstrapCaptureKey,
  resolveAndroidWidgetBootstrapCaptureDecision,
  resolveAndroidWidgetBootstrapTrust,
} from './workspace-shell-android-widget-bootstrap.helpers';

export interface WorkspaceShellAndroidWidgetBootstrapCaptureControllerOptions {
  getPendingBootstrap: () => AndroidWidgetBootstrapRequest | null;
  setPendingBootstrap: (request: AndroidWidgetBootstrapRequest | null) => void;
  setDeferredStartupEntryIntent: (startupEntryIntent: StartupEntryIntent | null) => void;
  persistPendingBootstrap: (request: AndroidWidgetBootstrapRequest | null) => void;
  persistDeferredStartupEntryIntent: (startupEntryIntent: StartupEntryIntent | null) => void;
  consumeStartupEntryIntent: (onCleanupFailed?: () => void) => void;
  readRuntimePlatform: () => Pick<RuntimePlatformSnapshot, 'isAndroid' | 'isTwa'>;
  warn: (message: string, context?: unknown) => void;
}

function errorCategory(error: unknown): 'Error' | 'non-error' {
  return error instanceof Error ? 'Error' : 'non-error';
}

export class WorkspaceShellAndroidWidgetBootstrapCaptureController {
  private captureKey: string | null = null;
  private capturedRouteUrl: string | null = null;
  private startupCleanupRequested = false;

  constructor(
    private readonly options: WorkspaceShellAndroidWidgetBootstrapCaptureControllerOptions,
  ) {}

  captureFromRoute(routeUrl: string | null): boolean {
    const decision = resolveAndroidWidgetBootstrapCaptureDecision({
      routeUrl,
      currentCaptureKey: this.captureKey,
      isTrustedBootstrapRequest: (bootstrapRequest, nextRouteUrl) =>
        resolveAndroidWidgetBootstrapTrust({
          bootstrapRequest,
          routeUrl: nextRouteUrl,
          runtimePlatform: this.options.readRuntimePlatform(),
          pendingBootstrap: this.options.getPendingBootstrap(),
        }),
    });

    if (decision.kind === 'none') {
      this.captureKey = decision.nextCaptureKey;
      if (this.captureKey === null) {
        this.startupCleanupRequested = false;
        this.capturedRouteUrl = null;
      }
      return false;
    }

    this.captureKey = decision.captureKey;
    this.capturedRouteUrl = routeUrl;
    this.startupCleanupRequested = false;

    if (decision.kind === 'corrupt' || decision.kind === 'untrusted') {
      this.clearPendingBootstrap();
      this.setDeferredStartupEntryIntent(decision.startupEntryIntent);
      this.safeWarn(decision.kind === 'corrupt'
        ? '忽略损坏的 Android widget bootstrap 参数'
        : '忽略不可信环境中的 Android widget bootstrap 请求');
      this.consumeStartupEntryIntent(decision.captureKey);
      return true;
    }

    const existing = this.options.getPendingBootstrap();
    if (
      existing?.originOwnerUserId
      && buildAndroidWidgetBootstrapCaptureKey(existing, routeUrl) === decision.captureKey
    ) {
      // Re-capture after a failed query cleanup must keep the owner-stamped durable request;
      // replacing it with the ownerless route request would widen the owner fence.
      return true;
    }

    this.options.setPendingBootstrap(decision.bootstrapRequest);
    this.persistPendingBootstrap(decision.bootstrapRequest);
    this.setDeferredStartupEntryIntent(decision.startupEntryIntent);
    // The startup query stays until the owner-bound capture is durably persisted and read back.
    return true;
  }

  /**
   * Consume the startup query only after the captured bootstrap is durably stored with its owner
   * and read back. Repeated requests for the same capture are ignored; a failed cleanup releases
   * the capture key so the next route evaluation can register the capture again.
   */
  consumeCapturedStartupEntryIntent(currentRouteUrl?: string | null): void {
    const captureKey = this.captureKey;
    if (!captureKey || this.startupCleanupRequested) return;
    if (currentRouteUrl !== undefined && !this.isCapturedRouteCurrent(currentRouteUrl)) {
      // A queued sync can settle after the user already left the captured route. That navigation
      // already dropped the startup query, so cleaning it up here would replace the live route.
      this.releaseCaptureKey(captureKey);
      return;
    }
    this.startupCleanupRequested = true;
    this.consumeStartupEntryIntent(captureKey);
  }

  /** True while the capture registered for `currentRouteUrl` is still the active capture. */
  isCapturedRouteCurrent(currentRouteUrl: string | null): boolean {
    return !!this.captureKey && this.capturedRouteUrl === currentRouteUrl;
  }

  clearCompletedBootstrapState(): void {
    this.setDeferredStartupEntryIntent(null);
    this.clearPendingBootstrap();
  }

  private clearPendingBootstrap(): void {
    this.options.setPendingBootstrap(null);
    this.persistPendingBootstrap(null);
  }

  private releaseCaptureKey(captureKey: string): void {
    if (this.captureKey === captureKey) {
      this.captureKey = null;
      this.capturedRouteUrl = null;
      this.startupCleanupRequested = false;
    }
  }

  private consumeStartupEntryIntent(captureKey: string): void {
    try {
      this.options.consumeStartupEntryIntent(() => this.releaseCaptureKey(captureKey));
    } catch (error) {
      this.releaseCaptureKey(captureKey);
      this.safeWarn('Android widget bootstrap startup query cleanup failed', {
        errorType: errorCategory(error),
      });
    }
  }

  private setDeferredStartupEntryIntent(startupEntryIntent: StartupEntryIntent | null): void {
    this.options.setDeferredStartupEntryIntent(startupEntryIntent);
    this.persistDeferredStartupEntryIntent(startupEntryIntent);
  }

  private persistPendingBootstrap(request: AndroidWidgetBootstrapRequest | null): void {
    try {
      this.options.persistPendingBootstrap(request);
    } catch (error) {
      this.safeWarn('Android widget bootstrap pending state persistence failed', {
        errorType: errorCategory(error),
        hostInstanceId: request?.hostInstanceId ?? null,
      });
    }
  }

  private persistDeferredStartupEntryIntent(startupEntryIntent: StartupEntryIntent | null): void {
    try {
      this.options.persistDeferredStartupEntryIntent(startupEntryIntent);
    } catch (error) {
      this.safeWarn('Android widget bootstrap startup intent persistence failed', {
        errorType: errorCategory(error),
        startupEntryIntent,
      });
    }
  }

  private safeWarn(message: string, context?: unknown): void {
    try {
      if (context === undefined) {
        this.options.warn(message);
      } else {
        this.options.warn(message, context);
      }
    } catch {
      // Bootstrap cleanup must not depend on observability sinks.
    }
  }
}
