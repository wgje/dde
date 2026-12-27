package app.nanoflow.host

import io.sentry.Sentry

internal object NanoflowSentry {
  fun captureUnexpected(error: Throwable, event: String) {
    if (!Sentry.isEnabled()) return
    Sentry.withScope { scope ->
      scope.setTag("component", "android-widget")
      scope.setTag("nanoflow_event", event)
      Sentry.captureException(error)
    }
  }
}
