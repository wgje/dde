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
  /** Called when the user explicitly dismisses the pending callback. */
  onDismiss?: () => void;
}

/** Coordinates Android widget callback navigation that may require a user gesture. */
export class WorkspaceShellAndroidWidgetManualCallbackController {
  constructor(private readonly options: WorkspaceShellAndroidWidgetManualCallbackOptions) {}

  /** Returns true only when a direct navigation call was issued without throwing. */
  navigate(callback: AndroidWidgetBootstrapCallbackResult): boolean {
    const windowRef = this.options.getWindow();
    if (!windowRef) return false;

    const runtimePlatform = this.options.readRuntimePlatform();
    // Chrome blocks external-scheme navigations without a user gesture. A TWA is
    // rendered by Chrome too, so both Android surfaces need the explicit action.
    const requiresManualCallback = runtimePlatform.isAndroid
      && this.options.getDocument() !== undefined;

    if (!requiresManualCallback) {
      try {
        windowRef.location.assign(callback.callbackUrl);
        return true;
      } catch (error) {
        this.safeWarn('Android widget callback 直接回跳失败，等待用户显式回跳', { error });
      }
    } else {
      this.safeWarn('Android widget callback 改为等待用户显式回跳');
    }
    this.options.pendingCallback.set(callback);
    return false;
  }

  continueManualCallback(): void {
    // The production and lab apps can both handle the bare scheme.
    this.navigateWithUserGesture('assign', 'callbackIntentUrl', 'Android widget callback 使用显式确认回跳');
  }

  useIntentFallback(): void {
    this.navigateWithUserGesture('replace', 'callbackUrl', 'Android widget callback 使用显式 scheme fallback');
  }

  clear(): void {
    this.clearSuppressedConfirmationSafely();
    this.options.pendingCallback.set(null);
  }

  dismiss(): void {
    this.clear();
    this.safeNotify(this.options.onDismiss);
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

    // A dispatch is not proof of delivery: Chrome may still silently block the
    // external scheme. The caller keeps the owner-bound durable request until an
    // explicit dismiss or a trusted next phase replaces it.
  }

  private safeNotify(callback: (() => void) | undefined): void {
    if (!callback) return;
    try {
      callback();
    } catch (error) {
      this.safeWarn('Android widget callback 生命周期回调失败', { error });
    }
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
