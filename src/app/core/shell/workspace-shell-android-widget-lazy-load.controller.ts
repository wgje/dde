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
import { WIDGET_BOOTSTRAP_TICKET_INVALID_NOTICE } from './workspace-shell-android-widget-bootstrap-completion.controller';

const MAX_CALLBACK_TIMER_MS = 2_147_483_647;
const BOOTSTRAP_RETRY_BASE_DELAY_MS = 1_000;
const BOOTSTRAP_RETRY_MAX_DELAY_MS = 30_000;
const BOOTSTRAP_RETRY_MAX_ATTEMPTS = 6;

interface BootstrapCompletionRetry {
  request: AndroidWidgetBootstrapRequest;
  ownerUserId: string;
  generation: number;
  attempts: number;
  exhausted: boolean;
  timer?: ReturnType<typeof setTimeout>;
}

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
  clearWarning?: () => void;
}

export class WorkspaceShellAndroidWidgetLazyLoadController {
  private readonly storage: WorkspaceShellAndroidWidgetBootstrapStorageController;
  private readonly manualCallback: WorkspaceShellAndroidWidgetManualCallbackController;
  private readonly bootstrap: WorkspaceShellAndroidWidgetBootstrapController;
  private readonly processing: WorkspaceShellAndroidWidgetBootstrapProcessingController;
  private completionGeneration: number | null = null;
  private completionRequest: AndroidWidgetBootstrapRequest | null = null;
  private manualCallbackScope: { request: AndroidWidgetBootstrapRequest; ownerUserId: string } | null = null;
  private callbackExpiryTimer: ReturnType<typeof setTimeout> | undefined;
  private completionRetry: BootstrapCompletionRetry | null = null;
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
      navigateToCallback: callback => this.offerCallback(callback),
      readRuntimePlatform: this.options.readRuntimePlatform,
      routeUrl: this.options.routeUrl,
      warn: (message, context) => {
        if (this.canPublishCompletion()) this.options.logger.warn(message, context);
      },
      warningToast: (title, message) => {
        if (this.canPublishCompletion()) this.options.warningToast(title, message);
      },
      onRetryableException: request => this.scheduleCompletionRetry(request),
      clearWarning: () => {
        this.resetCompletionRetry();
        this.safeClearTransientWarning();
      },
    });

    this.processing = this.createProcessingController();
  }

  private createProcessingController(): WorkspaceShellAndroidWidgetBootstrapProcessingController {
    return new WorkspaceShellAndroidWidgetBootstrapProcessingController({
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
      this.hasCurrentManualCallback();
    }
  }

  syncProcessing(): void {
    if (this.tornDown) return;
    const pendingRequest = this.options.pendingBootstrap();
    const retry = this.completionRetry;
    if (retry && (!pendingRequest || !this.matchesCompletionRetry(retry, pendingRequest, currentWidgetBootstrapAttempt()))) {
      this.resetCompletionRetry();
      this.safeClearTransientWarning();
    }
    this.hasCurrentManualCallback();
    this.processing.sync();
  }

  complete(
    bootstrapRequest: AndroidWidgetBootstrapRequest,
    generation = currentWidgetBootstrapAttempt(),
  ): Promise<void> {
    const retry = this.completionRetry;
    if (
      this.tornDown
      || !isWidgetBootstrapAttemptCurrent(generation)
      || this.bootstrap.isInFlight()
      || this.bootstrap.isAwaitingCallback(bootstrapRequest)
      || !this.isBootstrapIdentityReady()
      || (retry && this.matchesCompletionRetry(retry, bootstrapRequest, generation)
        && (retry.timer !== undefined || retry.exhausted))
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

  private scheduleCompletionRetry(request: AndroidWidgetBootstrapRequest): void {
    const generation = this.completionGeneration;
    const ownerUserId = this.options.currentUserId();
    if (this.tornDown || generation === null || !isWidgetBootstrapAttemptCurrent(generation)
      || !ownerUserId || !this.isBootstrapIdentityReady()) return;
    const pendingRequest = this.options.pendingBootstrap();
    if (!pendingRequest || !this.sameRequest(pendingRequest, request)) return;
    let retry = this.completionRetry;
    if (!retry || !this.matchesCompletionRetry(retry, request, generation)) {
      this.resetCompletionRetry();
      retry = { request, ownerUserId, generation, attempts: 0, exhausted: false };
      this.completionRetry = retry;
    }
    if (retry.timer !== undefined || retry.exhausted) return;
    if (retry.attempts >= BOOTSTRAP_RETRY_MAX_ATTEMPTS) {
      retry.exhausted = true;
      this.options.warningToast('小组件初始化失败', '自动重试未成功，请刷新页面继续');
      return;
    }
    const scheduledRetry = retry;
    const delay = Math.min(
      BOOTSTRAP_RETRY_BASE_DELAY_MS * (2 ** scheduledRetry.attempts),
      BOOTSTRAP_RETRY_MAX_DELAY_MS,
    );
    scheduledRetry.attempts += 1;
    scheduledRetry.timer = setTimeout(() => {
      if (this.completionRetry !== scheduledRetry) return;
      scheduledRetry.timer = undefined;
      const currentRequest = this.options.pendingBootstrap();
      if (
        this.tornDown
        || !this.isBootstrapIdentityReady()
        || !currentRequest
        || !this.matchesCompletionRetry(scheduledRetry, currentRequest, currentWidgetBootstrapAttempt())
      ) {
        // This retry owns the transient notice. Clear stale retry state and the
        // notice together when its owner or durable request is no longer current.
        this.resetCompletionRetry();
        this.safeClearTransientWarning();
        return;
      }
      this.syncProcessing();
    }, delay);
  }

  private matchesCompletionRetry(
    retry: BootstrapCompletionRetry,
    request: AndroidWidgetBootstrapRequest,
    generation: number,
  ): boolean {
    return retry.generation === generation
      && retry.ownerUserId === this.options.currentUserId()
      && this.sameRequest(retry.request, request);
  }

  private safeClearTransientWarning(): void {
    try {
      this.options.clearWarning?.();
    } catch {
      // Retry cleanup must not depend on the optional warning surface.
    }
  }
  private resetCompletionRetry(): void {
    const timer = this.completionRetry?.timer;
    if (timer !== undefined) clearTimeout(timer);
    this.completionRetry = null;
  }

  continueManualCallback(): void {
    if (this.hasCurrentManualCallback()) this.manualCallback.continueManualCallback();
  }

  useIntentFallback(): void {
    if (this.hasCurrentManualCallback()) this.manualCallback.useIntentFallback();
  }

  dismissManualCallback(): void {
    if (!this.hasCurrentManualCallback()) return;
    this.clearCallbackExpiry();
    this.manualCallbackScope = null;
    this.manualCallback.dismiss();
  }

  teardown(): void {
    this.tornDown = true;
    this.resetCompletionRetry();
    this.hasCurrentManualCallback();
  }

  private offerCallback(callback: AndroidWidgetBootstrapCallbackResult): boolean {
    if (!this.canPublishCompletion()) return false;
    const request = this.completionRequest;
    const ownerUserId = this.options.currentUserId();
    if (!request || !ownerUserId) return false;
    const expiresAt = request.bootstrapActionExpiresAtMs;
    if (expiresAt !== undefined && expiresAt <= Date.now()) {
      this.expireCallback();
      return false;
    }
    this.clearCallbackExpiry();
    const dispatched = this.manualCallback.navigate(callback);
    this.manualCallbackScope = this.options.pendingCallback() === callback ? { request, ownerUserId } : null;
    if (this.manualCallbackScope && expiresAt !== undefined) this.scheduleCallbackExpiry(expiresAt);
    return dispatched;
  }

  private scheduleCallbackExpiry(expiresAt: number): void {
    const scope = this.manualCallbackScope;
    this.callbackExpiryTimer = setTimeout(() => {
      if (scope === this.manualCallbackScope && this.hasCurrentManualCallback()) this.scheduleCallbackExpiry(expiresAt);
    }, Math.min(MAX_CALLBACK_TIMER_MS, Math.max(0, expiresAt - Date.now())));
  }

  private clearCallbackExpiry(): void {
    if (this.callbackExpiryTimer === undefined) return;
    clearTimeout(this.callbackExpiryTimer);
    this.callbackExpiryTimer = undefined;
  }

  private expireCallback(): void {
    this.clearCallbackExpiry();
    this.manualCallbackScope = null;
    // The local deadline retires navigation only. Keep the receipt request
    // available until the service rejects it or a new request replaces it.
    this.manualCallback.clear();
    const notice = WIDGET_BOOTSTRAP_TICKET_INVALID_NOTICE;
    this.options.warningToast(notice.title, notice.detail);
  }

  private hasCurrentManualCallback(): boolean {
    if (!this.options.pendingCallback()) {
      this.clearCallbackExpiry();
      this.manualCallbackScope = null;
      return false;
    }
    const scope = this.manualCallbackScope;
    const pendingRequest = this.options.pendingBootstrap();
    if (!this.tornDown && scope && pendingRequest
      && this.options.isSessionInitialized()
      && this.options.currentUserId() === scope.ownerUserId
      && this.sameRequest(pendingRequest, scope.request)) {
      const expiresAt = scope.request.bootstrapActionExpiresAtMs;
      if (expiresAt === undefined || Date.now() < expiresAt) return true;
      this.expireCallback();
      return false;
    }
    this.clearCallbackExpiry();
    this.manualCallbackScope = null;
    this.manualCallback.clear();
    // An unavailable session may recover under the same owner. The durable
    // request can then retrieve its original receipt with the same ticket.
    this.bootstrap.clearAwaitingCallback();
    return false;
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
      && left.bootstrapPhase === right.bootstrapPhase
      && left.uninstallFence === right.uninstallFence
      && left.bootstrapActionExpiresAtMs === right.bootstrapActionExpiresAtMs;
  }

  private mutateBootstrapState(action: () => void): void {
    if (this.captureMutationActive || this.canPublishCompletion()) action();
  }
}
