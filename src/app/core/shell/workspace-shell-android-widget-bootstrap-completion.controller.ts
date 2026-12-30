import { ErrorCodes } from '../../../utils/result';
import type { AndroidWidgetBootstrapCallbackResult } from '../../../services/widget-binding.service';
import type { AndroidWidgetBootstrapRequest } from '../../../utils/startup-entry-intent';

export const WIDGET_BOOTSTRAP_OUTCOME_PENDING_NOTICE = {
  title: '绑定结果待确认',
  detail: '刷新页面可继续核对原请求',
} as const;
export const WIDGET_BOOTSTRAP_TICKET_INVALID_NOTICE = {
  title: '绑定请求已失效',
  detail: '请从桌面重新打开 NanoFlow 小组件',
} as const;
export const WIDGET_BOOTSTRAP_RETRY_NOTICE = {
  title: '小组件初始化暂未完成',
  detail: '正在自动重试；仍失败时请刷新页面',
} as const;

export type WorkspaceShellAndroidWidgetBootstrapCompleteResult =
  | { ok: true; value: AndroidWidgetBootstrapCallbackResult }
  | { ok: false; error: { code: string; message: string } };

export interface WorkspaceShellAndroidWidgetBootstrapCompletionControllerOptions {
  completeAndroidBootstrap: (
    request: AndroidWidgetBootstrapRequest,
  ) => Promise<WorkspaceShellAndroidWidgetBootstrapCompleteResult>;
  currentUserId: () => string | null;
  isSessionInitialized: () => boolean;
  /** True when the callback navigation was dispatched; false when it still waits for a user gesture. */
  navigateToCallback: (callback: AndroidWidgetBootstrapCallbackResult) => boolean | void;
  settleBootstrapState: () => void;
  warn: (message: string, context?: unknown) => void;
  warningToast: (title: string, message: string) => void;
  /** Schedules a bounded, backoff retry for a transient completion exception. */
  onRetryableException?: (request: AndroidWidgetBootstrapRequest) => void;
  /** Clears a transient retry notice once completion succeeds, when the host supports it. */
  clearWarning?: () => void;
}

export class WorkspaceShellAndroidWidgetBootstrapCompletionController {
  private inFlight = false;
  private awaitingRequest: AndroidWidgetBootstrapRequest | null = null;

  constructor(
    private readonly options: WorkspaceShellAndroidWidgetBootstrapCompletionControllerOptions,
  ) {}

  isInFlight(): boolean {
    return this.inFlight;
  }

  async complete(bootstrapRequest: AndroidWidgetBootstrapRequest): Promise<void> {
    const completionUserId = this.options.currentUserId();
    const sessionInitializedAtStart = this.options.isSessionInitialized();
    this.inFlight = true;

    try {
      let result: WorkspaceShellAndroidWidgetBootstrapCompleteResult;
      try {
        result = await this.options.completeAndroidBootstrap(bootstrapRequest);
      } catch (error) {
        this.handleCompletionException(
          error,
          bootstrapRequest,
          completionUserId,
          sessionInitializedAtStart,
        );
        return;
      }

      if (!this.isCompletionScopeCurrent(completionUserId, sessionInitializedAtStart)) {
        this.safeWarn('忽略陈旧的 Android widget bootstrap 完成结果', {
          hostInstanceId: bootstrapRequest.hostInstanceId,
          completionUserId,
          currentUserId: this.options.currentUserId(),
          sessionInitialized: this.options.isSessionInitialized(),
        });
        return;
      }

      if (!result.ok) {
        this.safeClearWarning();
        // An unconfirmed ticket may already have a server receipt. Preserve the
        // owner-bound request for reload and defer automatic retries in this page.
        const canResume = result.error.code === ErrorCodes.WIDGET_BOOTSTRAP_OUTCOME_UNKNOWN
          && !!bootstrapRequest.bootstrapTicketId
          && !!bootstrapRequest.bootstrapTicket;
        this.awaitingRequest = canResume ? bootstrapRequest : null;
        if (!canResume) this.options.settleBootstrapState();
        this.safeWarn('Android widget bootstrap 失败', {
          code: result.error.code,
          message: result.error.message,
          hostInstanceId: bootstrapRequest.hostInstanceId,
        });
        this.showFailure(result.error.code, canResume);
        return;
      }

      this.safeClearWarning();
      // Keep the owner-bound durable request across the callback handoff. A dispatched
      // location assignment can still be silently blocked by Chrome, so only an explicit
      // dismiss, expiry/owner mismatch, or trusted next-phase capture may clear it. A page
      // reload then resumes through the idempotent server re-redeem.
      this.awaitingRequest = bootstrapRequest;
      this.dispatchCallback(bootstrapRequest, result.value);
    } finally {
      this.inFlight = false;
    }
  }

  private handleCompletionException(
    error: unknown,
    bootstrapRequest: AndroidWidgetBootstrapRequest,
    completionUserId: string | null,
    sessionInitializedAtStart: boolean,
  ): void {
    if (!this.isCompletionScopeCurrent(completionUserId, sessionInitializedAtStart)) {
      this.safeWarn('忽略陈旧的 Android widget bootstrap 完成异常', {
        hostInstanceId: bootstrapRequest.hostInstanceId,
        completionUserId,
        currentUserId: this.options.currentUserId(),
        sessionInitialized: this.options.isSessionInitialized(),
      });
      return;
    }
    this.safeWarn('Android widget bootstrap 完成异常', {
      error,
      hostInstanceId: bootstrapRequest.hostInstanceId,
    });
    this.safeWarningToast(
      WIDGET_BOOTSTRAP_RETRY_NOTICE.title,
      WIDGET_BOOTSTRAP_RETRY_NOTICE.detail,
    );
    this.safeRetry(bootstrapRequest);
  }

  private showFailure(code: string, canResume: boolean): void {
    if (canResume || code === ErrorCodes.WIDGET_BOOTSTRAP_TICKET_INVALID) {
      const notice = canResume ? WIDGET_BOOTSTRAP_OUTCOME_PENDING_NOTICE : WIDGET_BOOTSTRAP_TICKET_INVALID_NOTICE;
      this.safeWarningToast(notice.title, notice.detail);
      return;
    }
    this.safeWarningToast('Android 小组件初始化失败', '绑定未完成，请重新打开 NanoFlow 小组件');
  }

  private dispatchCallback(
    bootstrapRequest: AndroidWidgetBootstrapRequest,
    callback: AndroidWidgetBootstrapCallbackResult,
  ): void {
    try {
      this.options.navigateToCallback(callback);
    } catch (error) {
      this.safeWarn('Android widget callback 回跳失败，保留请求等待重试', {
        error,
        hostInstanceId: bootstrapRequest.hostInstanceId,
      });
    }
  }
  isAwaitingCallback(bootstrapRequest: AndroidWidgetBootstrapRequest): boolean {
    return this.awaitingRequest !== null && this.sameRequest(this.awaitingRequest, bootstrapRequest);
  }

  clearAwaitingCallback(): void {
    this.awaitingRequest = null;
  }

  private sameRequest(
    left: AndroidWidgetBootstrapRequest,
    right: AndroidWidgetBootstrapRequest,
  ): boolean {
    return left.callbackUri === right.callbackUri
      && left.installationId === right.installationId
      && left.deviceId === right.deviceId
      && left.bootstrapNonce === right.bootstrapNonce
      && left.hostInstanceId === right.hostInstanceId
      && left.bootstrapTicketId === right.bootstrapTicketId
      && left.bootstrapTicket === right.bootstrapTicket
      && left.bootstrapPhase === right.bootstrapPhase
      && left.uninstallFence === right.uninstallFence
      && left.bootstrapActionExpiresAtMs === right.bootstrapActionExpiresAtMs
      && left.originOwnerUserId === right.originOwnerUserId;
  }
  private isCompletionScopeCurrent(
    completionUserId: string | null,
    sessionInitializedAtStart: boolean,
  ): boolean {
    return sessionInitializedAtStart
      && !!completionUserId
      && this.options.isSessionInitialized()
      && this.options.currentUserId() === completionUserId;
  }

  private safeWarn(message: string, context?: unknown): void {
    try {
      if (context === undefined) {
        this.options.warn(message);
      } else {
        this.options.warn(message, context);
      }
    } catch {
      // Completion cleanup must not depend on observability sinks.
    }
  }

  private safeRetry(bootstrapRequest: AndroidWidgetBootstrapRequest): void {
    try {
      this.options.onRetryableException?.(bootstrapRequest);
    } catch {
      // Retry scheduling is best-effort; the durable request remains for reload recovery.
    }
  }

  private safeClearWarning(): void {
    try {
      this.options.clearWarning?.();
    } catch {
      // A stale transient notice must not block the successful callback handoff.
    }
  }

  private safeWarningToast(title: string, message: string): void {
    try {
      this.options.warningToast(title, message);
    } catch {
      // Completion is already settled before notifying the user.
    }
  }
}
