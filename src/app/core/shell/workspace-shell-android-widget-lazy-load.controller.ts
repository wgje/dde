import type { WritableSignal } from '@angular/core';
import type { BeforeUnloadManagerService } from '../../../services/before-unload-manager.service';
import type { CategoryLogger } from '../../../services/logger.service';
import type { AndroidWidgetBootstrapCallbackResult } from '../../../services/widget-binding.service';
import type { RuntimePlatformSnapshot } from '../../../utils/runtime-platform';
import type {
  AndroidWidgetBootstrapRequest,
  StartupEntryIntent,
} from '../../../utils/startup-entry-intent';
import { WorkspaceShellAndroidWidgetBootstrapController } from './workspace-shell-android-widget-bootstrap.controller';
import {
  currentWidgetBootstrapAttempt,
  isWidgetBootstrapAttemptCurrent,
  WorkspaceShellAndroidWidgetBootstrapProcessingController,
} from './workspace-shell-android-widget-bootstrap-processing.controller';
import { WorkspaceShellAndroidWidgetBootstrapStorageController } from './workspace-shell-android-widget-bootstrap-storage.controller';
import { WorkspaceShellAndroidWidgetManualCallbackController } from './workspace-shell-android-widget-manual-callback.controller';
import { AUTH_CONFIG } from '../../../config/auth.config';

type AndroidWidgetBootstrapCompleteResult =
  | { ok: true; value: AndroidWidgetBootstrapCallbackResult }
  | { ok: false; error: { code: string; message: string } };

interface WorkspaceShellAndroidWidgetLazyLoadWindow {
  location: Pick<Location, 'assign' | 'replace'>;
}

export interface WorkspaceShellAndroidWidgetLazyLoadControllerOptions {
  getStorage: () => Storage | null;
  pendingBootstrap: WritableSignal<AndroidWidgetBootstrapRequest | null>;
  pendingCallback: WritableSignal<AndroidWidgetBootstrapCallbackResult | null>;
  deferredStartupEntryIntent: WritableSignal<StartupEntryIntent | null>;
  currentUserId: () => string | null;
  isSessionInitialized: () => boolean;
  completeAndroidBootstrap: (
    request: AndroidWidgetBootstrapRequest,
  ) => Promise<AndroidWidgetBootstrapCompleteResult>;
  consumeStartupEntryIntent: (onCleanupFailed?: () => void) => void;
  beforeUnloadManager: Pick<BeforeUnloadManagerService, 'suppressNextConfirmation'>;
  logger: Pick<CategoryLogger, 'warn'>;
  getWindow: () => WorkspaceShellAndroidWidgetLazyLoadWindow | undefined;
  getDocument: () => Document | object | undefined;
  readRuntimePlatform: () => Pick<RuntimePlatformSnapshot, 'isAndroid' | 'isTwa'>;
  /** Live route source; guards deferred startup-query cleanup against stale queued syncs. */
  routeUrl?: () => string | null;
  warningToast: (title: string, message: string) => void;
}

export class WorkspaceShellAndroidWidgetLazyLoadController {
  private readonly storage: WorkspaceShellAndroidWidgetBootstrapStorageController;
  private readonly manualCallback: WorkspaceShellAndroidWidgetManualCallbackController;
  private readonly bootstrap: WorkspaceShellAndroidWidgetBootstrapController;
  private readonly processing: WorkspaceShellAndroidWidgetBootstrapProcessingController;
  private completionGeneration: number | null = null;
  private completionRequest: AndroidWidgetBootstrapRequest | null = null;
  private captureMutationActive = false;
  private tornDown = false;

  constructor(private readonly options: WorkspaceShellAndroidWidgetLazyLoadControllerOptions) {
    this.storage = new WorkspaceShellAndroidWidgetBootstrapStorageController({
      getStorage: this.options.getStorage,
      pendingAndroidWidgetBootstrap: this.options.pendingBootstrap,
      deferredStartupEntryIntent: this.options.deferredStartupEntryIntent,
    });

    this.manualCallback = new WorkspaceShellAndroidWidgetManualCallbackController({
      pendingCallback: this.options.pendingCallback,
      beforeUnloadManager: this.options.beforeUnloadManager,
      logger: this.options.logger,
      getWindow: this.options.getWindow,
      getDocument: this.options.getDocument,
      readRuntimePlatform: this.options.readRuntimePlatform,
      onDismiss: () => this.bootstrap.settleCallbackHandoff(),
    });

    this.bootstrap = new WorkspaceShellAndroidWidgetBootstrapController({
      getPendingBootstrap: () => this.options.pendingBootstrap(),
      setPendingBootstrap: request => this.mutateBootstrapState(() =>
        this.options.pendingBootstrap.set(request)),
      setDeferredStartupEntryIntent: startupEntryIntent => this.mutateBootstrapState(() =>
        this.options.deferredStartupEntryIntent.set(startupEntryIntent)),
      persistPendingBootstrap: request => this.mutateBootstrapState(() =>
        this.storage.persistPendingBootstrap(request)),
      persistDeferredStartupEntryIntent: startupEntryIntent => this.mutateBootstrapState(() =>
        this.storage.persistDeferredStartupEntryIntent(startupEntryIntent)),
      consumeStartupEntryIntent: this.options.consumeStartupEntryIntent,
      completeAndroidBootstrap: request => this.completeCurrentBootstrap(request),
      currentUserId: this.options.currentUserId,
      isSessionInitialized: this.options.isSessionInitialized,
      navigateToCallback: callback =>
        this.canPublishCompletion() ? this.manualCallback.navigate(callback) : false,
      readRuntimePlatform: this.options.readRuntimePlatform,
      routeUrl: this.options.routeUrl,
      warn: (message, context) => {
        if (this.canPublishCompletion()) this.options.logger.warn(message, context);
      },
      warningToast: (title, message) => {
        if (this.canPublishCompletion()) this.options.warningToast(title, message);
      },
    });

    this.processing = new WorkspaceShellAndroidWidgetBootstrapProcessingController({
      pendingBootstrap: () => this.options.pendingBootstrap(),
      currentUserId: this.options.currentUserId,
      isSessionInitialized: this.options.isSessionInitialized,
      isInFlight: () => this.bootstrap.isInFlight(),
      preparePendingBootstrap: (request, ownerUserId, isCurrent) =>
        this.storage.preparePendingBootstrap(request, ownerUserId, isCurrent),
      completeAndroidWidgetBootstrap: (bootstrapRequest, generation) =>
        this.complete(bootstrapRequest, generation),
      isCapturedRouteCurrent: () => this.bootstrap.isCapturedRouteCurrent(),
      onBootstrapDurablyPersisted: () => this.bootstrap.consumeCapturedStartupEntryIntent(),
    });
  }

  restoreAll(): void {
    this.storage.restoreAll();
  }

  persistPendingBootstrap(request: AndroidWidgetBootstrapRequest | null): void {
    if (this.tornDown) return;
    this.storage.persistPendingBootstrap(request);
  }

  persistDeferredStartupEntryIntent(startupEntryIntent: StartupEntryIntent | null): void {
    if (this.tornDown) return;
    this.storage.persistDeferredStartupEntryIntent(startupEntryIntent);
  }

  captureFromRoute(routeUrl: string | null): boolean {
    if (this.tornDown) return false;
    this.captureMutationActive = true;
    try {
      return this.bootstrap.captureFromRoute(routeUrl);
    } finally {
      this.captureMutationActive = false;
    }
  }

  syncProcessing(): void {
    if (this.tornDown) return;
    this.processing.sync();
  }

  complete(
    bootstrapRequest: AndroidWidgetBootstrapRequest,
    generation = currentWidgetBootstrapAttempt(),
  ): Promise<void> {
    if (
      this.tornDown
      || !isWidgetBootstrapAttemptCurrent(generation)
      || this.bootstrap.isInFlight()
      || this.bootstrap.isAwaitingCallback(bootstrapRequest)
      || !this.isBootstrapIdentityReady()
    ) {
      return Promise.resolve();
    }
    this.completionGeneration = generation;
    this.completionRequest = bootstrapRequest;
    return this.bootstrap.complete(bootstrapRequest).finally(() => {
      if (this.completionGeneration !== generation) return;
      const pendingRequest = this.options.pendingBootstrap();
      const shouldContinue = !this.tornDown
        && !!pendingRequest
        && !this.sameRequest(pendingRequest, bootstrapRequest);
      this.completionGeneration = null;
      this.completionRequest = null;
      if (shouldContinue) this.syncProcessing();
    });
  }

  continueManualCallback(): void {
    this.manualCallback.continueManualCallback();
  }

  useIntentFallback(): void {
    this.manualCallback.useIntentFallback();
  }

  dismissManualCallback(): void {
    this.manualCallback.dismiss();
  }

  teardown(): void {
    this.tornDown = true;
  }

  /**
   * Bootstrap may only run for an established, non-local session. This mirrors the
   * gate in `processing.sync()` so a direct `complete()` call can never dispatch a
   * widget-register before the session is ready.
   */
  private isBootstrapIdentityReady(): boolean {
    if (!this.options.isSessionInitialized()) return false;
    const ownerUserId = this.options.currentUserId();
    return !!ownerUserId && ownerUserId !== AUTH_CONFIG.LOCAL_MODE_USER_ID;
  }
  private async completeCurrentBootstrap(
    request: AndroidWidgetBootstrapRequest,
  ): Promise<AndroidWidgetBootstrapCompleteResult> {
    const generation = this.completionGeneration;
    if (
      this.tornDown
      || generation === null
      || !isWidgetBootstrapAttemptCurrent(generation)
    ) {
      throw new Error('stale Android widget bootstrap attempt');
    }
    // The lazy import above resolves asynchronously, so identity must be re-checked
    // immediately before dispatch: a logout/login during that await must not send
    // widget-register under a different session.
    if (!this.isBootstrapIdentityReady()) {
      throw new Error('stale Android widget bootstrap identity');
    }
    const result = await this.options.completeAndroidBootstrap(request);
    if (this.tornDown || !isWidgetBootstrapAttemptCurrent(generation)) {
      throw new Error('stale Android widget bootstrap result');
    }
    return result;
  }

  private canPublishCompletion(): boolean {
    if (this.tornDown) return false;
    if (this.completionGeneration === null) return true;
    if (!isWidgetBootstrapAttemptCurrent(this.completionGeneration)) return false;
    const pendingRequest = this.options.pendingBootstrap();
    if (!pendingRequest) return true;
    return !this.completionRequest || this.sameRequest(pendingRequest, this.completionRequest);
  }

  private sameRequest(
    left: AndroidWidgetBootstrapRequest,
    right: AndroidWidgetBootstrapRequest,
  ): boolean {
    return left.callbackUri === right.callbackUri
      && left.installationId === right.installationId
      && left.deviceId === right.deviceId
      && left.deviceSecret === right.deviceSecret
      && left.clientVersion === right.clientVersion
      && left.instanceId === right.instanceId
      && left.hostInstanceId === right.hostInstanceId
      && left.sizeBucket === right.sizeBucket
      && left.bootstrapNonce === right.bootstrapNonce
      && left.pendingPushToken === right.pendingPushToken
      && left.bootstrapTicket === right.bootstrapTicket
      && left.bootstrapTicketId === right.bootstrapTicketId
      && left.originOwnerUserId === right.originOwnerUserId
      && left.bootstrapPhase === right.bootstrapPhase;
  }

  private mutateBootstrapState(action: () => void): void {
    if (this.captureMutationActive || this.canPublishCompletion()) action();
  }
}
