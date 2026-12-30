import { ApplicationRef, WritableSignal, signal } from '@angular/core';
import { createApplication, type ApplicationConfig } from '@angular/platform-browser';
import { LoggerService } from '../services/logger.service';
import { SupabaseClientService } from '../services/supabase-client.service';
import type { OperationError, Result } from '../utils/result';
import type { AndroidWidgetBootstrapRequest, StartupEntryIntent } from '../utils/startup-entry-intent';
import { WorkspaceShellAndroidWidgetLazyLoadController } from '../app/core/shell/workspace-shell-android-widget-lazy-load.controller';
import {
  WidgetBootstrapProtocolClient,
  type AndroidWidgetBootstrapCallbackResult,
} from './widget-bootstrap-protocol.client';
import {
  createWidgetBootstrapSessionBridge,
  type WidgetBootstrapSessionBridge,
} from './widget-bootstrap-session';

export interface WidgetBootstrapRuntimeOptions {
  windowRef?: Window;
  documentRef?: Document;
  providers?: ApplicationConfig['providers'];
  completeAndroidBootstrap?: (
    request: AndroidWidgetBootstrapRequest,
  ) => Promise<Result<AndroidWidgetBootstrapCallbackResult, OperationError>>;
}

export interface WidgetBootstrapRuntime {
  readonly appRef: ApplicationRef;
  readonly controller: WorkspaceShellAndroidWidgetLazyLoadController;
  readonly session: WidgetBootstrapSessionBridge;
  readonly pendingBootstrap: WritableSignal<AndroidWidgetBootstrapRequest | null>;
  readonly pendingCallback: WritableSignal<AndroidWidgetBootstrapCallbackResult | null>;
  readonly deferredStartupEntryIntent: WritableSignal<StartupEntryIntent | null>;
  readonly warningMessage: WritableSignal<string | null>;
  startSession(): Promise<void>;
  restorePending(): void;
  captureRoute(routeUrl: string | null): boolean;
  dispose(): void;
}

const noopBeforeUnload = {
  suppressNextConfirmation: () => undefined,
  clearSuppressedConfirmation: () => undefined,
};

/**
 * Minimal DI island for widget bootstrap. It intentionally creates no root
 * component, router, AuthService, workspace shell, business store, or Guard.
 */
export async function createWidgetBootstrapRuntime(
  options: WidgetBootstrapRuntimeOptions = {},
): Promise<WidgetBootstrapRuntime> {
  const windowRef = options.windowRef ?? window;
  const documentRef = options.documentRef ?? document;
  let session: WidgetBootstrapSessionBridge | null = null;
  let controller: WorkspaceShellAndroidWidgetLazyLoadController | null = null;

  const appRef = await createApplication({
    providers: [
      ...(options.providers ?? []),
    ],
  });

  try {
    const supabase = appRef.injector.get(SupabaseClientService);
    const logger = appRef.injector.get(LoggerService).category('WidgetBootstrap');
    const controllerLogger = createSafeControllerLogger(logger);

    const pendingBootstrap = signal<AndroidWidgetBootstrapRequest | null>(null);
    const pendingCallback = signal<AndroidWidgetBootstrapCallbackResult | null>(null);
    const deferredStartupEntryIntent = signal<StartupEntryIntent | null>(null);
    const warningMessage = signal<string | null>(null);

    session = createWidgetBootstrapSessionBridge(
      supabase,
      () => controller?.syncProcessing(),
      stage => logger.warn('Android widget session startup timed out', { stage }),
    );
    const protocol = new WidgetBootstrapProtocolClient({
      supabase,
      logger,
      ownerReader: () => session?.currentUserId() ?? null,
      loginRevisionReader: session.readLoginRevision,
      // Minimal entry must never forward service error text, tokens, or ticket URLs.
      safeDiagnostics: true,
    });

    controller = new WorkspaceShellAndroidWidgetLazyLoadController({
      getStorage: () => readSessionStorage(windowRef),
      pendingBootstrap,
      pendingCallback,
      deferredStartupEntryIntent,
      currentUserId: () => session?.currentUserId() ?? null,
      isSessionInitialized: () => session?.sessionInitialized() ?? false,
      completeAndroidBootstrap: request => options.completeAndroidBootstrap
        ? options.completeAndroidBootstrap(request)
        : protocol.completeAndroidBootstrap(request),
      consumeStartupEntryIntent: onCleanupFailed => {
        try {
          const url = new URL(windowRef.location.href);
          url.searchParams.delete('ngsw-bypass');
          // Keep reloads on the minimal entry instead of falling back to the
          // ordinary workspace shell after the startup query is consumed.
          url.hash = '#/widget-bootstrap';
          windowRef.history.replaceState(windowRef.history.state, '', url.href);
        } catch {
          onCleanupFailed?.();
        }
      },
      beforeUnloadManager: noopBeforeUnload,
      logger: controllerLogger,
      getWindow: () => windowRef,
      getDocument: () => documentRef,
      // A bootstrap entry always requires an explicit user gesture for the
      // external-scheme callback, even if platform heuristics are incomplete.
      readRuntimePlatform: () => ({ isAndroid: true, isTwa: true }),
      routeUrl: () => windowRef.location.href,
      warningToast: (title, message) => {
        warningMessage.set(message ? `${title}：${message}` : title);
      },
      clearWarning: () => warningMessage.set(null),
    });

    const runtime: WidgetBootstrapRuntime = {
      appRef,
      controller,
      session,
      pendingBootstrap,
      pendingCallback,
      deferredStartupEntryIntent,
      warningMessage,
      startSession: async () => {
        await session?.start();
        controller?.syncProcessing();
      },
      restorePending: () => controller?.restoreAll(),
      captureRoute: routeUrl => controller?.captureFromRoute(routeUrl) ?? false,
      dispose: () => {
        try {
          controller?.teardown();
        } catch {
          // Best effort cleanup only.
        }
        session?.dispose();
        appRef.destroy();
      },
    };
    return runtime;
  } catch (error) {
    appRef.destroy();
    throw error;
  }
}

const SAFE_CONTROLLER_DIAGNOSTIC_MESSAGE = 'Android widget bootstrap controller diagnostic';
const SAFE_CONTROLLER_ERROR_TYPES = new Set([
  'Error',
  'TypeError',
  'RangeError',
  'SyntaxError',
  'AbortError',
  'TimeoutError',
  'FunctionsHttpError',
  'FunctionsRelayError',
  'AuthApiError',
  'AuthRetryableFetchError',
  'AuthSessionMissingError',
  'non-error',
]);

function safeControllerErrorType(error: unknown): string {
  if (error === undefined) return 'none';
  if (error === null) return 'null';
  if (error instanceof Error) {
    return SAFE_CONTROLLER_ERROR_TYPES.has(error.name) ? error.name : 'Error';
  }
  return typeof error;
}

function safeControllerContextErrorType(context: unknown): string {
  try {
    if (context === undefined) return 'none';
    if (context === null) return 'null';
    if (context instanceof Error) return safeControllerErrorType(context);
    if (typeof context !== 'object') return typeof context;
    const record = context as { error?: unknown; errorType?: unknown };
    if ('error' in record) return safeControllerErrorType(record.error);
    if (typeof record.errorType === 'string' && SAFE_CONTROLLER_ERROR_TYPES.has(record.errorType)) {
      return record.errorType;
    }
    return 'none';
  } catch {
    return 'none';
  }
}

function createSafeControllerLogger(
  logger: ReturnType<LoggerService['category']>,
): Pick<ReturnType<LoggerService['category']>, 'warn'> {
  return {
    warn(_message: string, context?: unknown): void {
      logger.warn(SAFE_CONTROLLER_DIAGNOSTIC_MESSAGE, {
        stage: 'controller-warning',
        category: 'controller',
        errorType: safeControllerContextErrorType(context),
      });
    },
  };
}

function readSessionStorage(windowRef: Window): Storage | null {
  try {
    return windowRef.sessionStorage;
  } catch {
    // Session storage may be blocked in private or restricted browsing contexts.
  }
  return null;
}
