import type { WritableSignal } from '@angular/core';
import type { BeforeUnloadManagerService } from '../../../services/before-unload-manager.service';
import type { CategoryLogger } from '../../../services/logger.service';
import type { AndroidWidgetBootstrapCallbackResult } from '../../../services/widget-binding.service';
import type { RuntimePlatformSnapshot } from '../../../utils/runtime-platform';

interface WorkspaceShellAndroidWidgetManualCallbackWindow {
  location: Pick<Location, 'assign' | 'replace'>;
}

interface WorkspaceShellAndroidWidgetManualCallbackOptions {
  pendingCallback: WritableSignal<AndroidWidgetBootstrapCallbackResult | null>;
  beforeUnloadManager: Pick<BeforeUnloadManagerService, 'suppressNextConfirmation'>
    & Partial<Pick<BeforeUnloadManagerService, 'clearSuppressedConfirmation'>>;
  logger: Pick<CategoryLogger, 'warn'>;
  getWindow: () => WorkspaceShellAndroidWidgetManualCallbackWindow | undefined;
  getDocument: () => Document | object | undefined;
  readRuntimePlatform: () => Pick<RuntimePlatformSnapshot, 'isAndroid' | 'isTwa'>;
}

/** Coordinates Android widget callback navigation that may require a user gesture. */
export class WorkspaceShellAndroidWidgetManualCallbackController {
  constructor(private readonly options: WorkspaceShellAndroidWidgetManualCallbackOptions) {}

  navigate(callback: AndroidWidgetBootstrapCallbackResult): void {
    const windowRef = this.options.getWindow();
    if (!windowRef) return;

    const runtimePlatform = this.options.readRuntimePlatform();
    // Chrome blocks external-scheme navigations without a user gesture. A TWA is
    // rendered by Chrome too, so both Android surfaces need the explicit action.
    const requiresManualCallback = runtimePlatform.isAndroid
      && this.options.getDocument() !== undefined;

    if (!requiresManualCallback) {
      try {
        windowRef.location.assign(callback.callbackUrl);
      } catch (error) {
        this.safeWarn('Android widget callback 直接回跳失败，等待用户显式回跳', { error });
        this.options.pendingCallback.set(callback);
      }
      return;
    }

    this.safeWarn('Android widget callback 改为等待用户显式回跳');
    this.options.pendingCallback.set(callback);
  }

  continueManualCallback(): void {
    this.navigateWithUserGesture('assign', 'callbackUrl', 'Android widget callback 使用显式确认回跳');
  }

  useIntentFallback(): void {
    this.navigateWithUserGesture('replace', 'callbackIntentUrl', 'Android widget callback 使用显式 intent fallback');
  }

  dismiss(): void {
    this.clearSuppressedConfirmationSafely();
    this.options.pendingCallback.set(null);
  }

  private navigateWithUserGesture(
    action: 'assign' | 'replace',
    target: 'callbackUrl' | 'callbackIntentUrl',
    logMessage: string,
  ): void {
    const callback = this.options.pendingCallback();
    const windowRef = this.options.getWindow();
    if (!callback || !windowRef) return;

    this.safeWarn(logMessage);
    // Register the beforeunload suppression before dispatching navigation, or the
    // browser may prompt on the way out and never deliver the callback.
    try {
      this.options.beforeUnloadManager.suppressNextConfirmation();
    } catch (error) {
      this.safeWarn('Android widget callback beforeunload 抑制失败，继续尝试回跳', {
        action,
        error,
      });
    }

    try {
      windowRef.location[action](callback[target]);
    } catch (error) {
      this.clearSuppressedConfirmationSafely();
      this.safeWarn('Android widget callback 回跳失败', { action, error });
      return;
    }

    // A dispatched navigation can still be silently blocked (external scheme
    // without a trusted gesture), so keep the pending callback for retry or the
    // intent fallback. Only an explicit dismiss or an actual document teardown
    // clears it.
  }

  private clearSuppressedConfirmationSafely(): void {
    try {
      this.options.beforeUnloadManager.clearSuppressedConfirmation?.();
    } catch (error) {
      this.safeWarn('Android widget callback beforeunload 抑制取消失败', { error });
    }
  }

  private safeWarn(message: string, data?: unknown): void {
    try {
      if (data === undefined) {
        this.options.logger.warn(message);
      } else {
        this.options.logger.warn(message, data);
      }
    } catch {
      // Android widget callback navigation must not depend on observability sinks.
    }
  }
}
