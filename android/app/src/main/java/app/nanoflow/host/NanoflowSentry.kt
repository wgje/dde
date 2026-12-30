package app.nanoflow.host

import android.content.Context
import io.sentry.Sentry

internal enum class NanoflowWidgetBootstrapFailureStage(val event: String) {
  CONSUME("widget_bootstrap_callback_consume_failed"),
  RECOVERY("widget_bootstrap_pending_recovery_failed"),
  RENDER("widget_bootstrap_local_render_failed"),
}

internal object NanoflowSentry {
  private const val BOOTSTRAP_CAPTURE_PREFERENCES = "nanoflow-widget-bootstrap-telemetry"

  fun captureUnexpected(error: Throwable, event: String) {
    if (!Sentry.isEnabled()) return
    Sentry.withScope { scope ->
      scope.setTag("component", "android-widget")
      scope.setTag("nanoflow_event", event)
      Sentry.captureException(error)
    }
  }

  /** Never forwards callback input or the original exception, which may embed it. */
  @Synchronized
  fun captureBootstrapFailure(context: Context, stage: NanoflowWidgetBootstrapFailureStage) {
    if (!Sentry.isEnabled()) return
    // Observability is best effort and must not strand the serialized callback queue.
    runCatching {
      val gate = NanoflowWidgetFailureCaptureGate(
        context.getSharedPreferences(BOOTSTRAP_CAPTURE_PREFERENCES, Context.MODE_PRIVATE),
      )
      captureBoundedBootstrapFailure(gate, stage, ::captureBootstrapDiagnostic)
    }
  }

  private fun captureBootstrapDiagnostic(error: Throwable, event: String) {
    Sentry.withScope { scope ->
      scope.clearBreadcrumbs()
      scope.setRequest(null)
      scope.setUser(null)
      scope.setFingerprint(listOf("nanoflow", "android-widget", event))
      scope.setTag("component", "android-widget")
      scope.setTag("nanoflow_event", event)
      Sentry.captureException(error)
    }
  }
}

internal fun captureBoundedBootstrapFailure(
  gate: NanoflowWidgetFailureCaptureGate,
  stage: NanoflowWidgetBootstrapFailureStage,
  capture: (Throwable, String) -> Unit,
) {
  if (gate.tryAcquire(stage.event)) {
    capture(IllegalStateException(stage.event), stage.event)
  }
}
