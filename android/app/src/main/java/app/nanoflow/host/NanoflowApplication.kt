package app.nanoflow.host

import android.app.Application
import android.os.Build
import io.sentry.android.core.SentryAndroid

/**
 * Initializes native crash and ANR reporting only when a DSN is supplied by the build.
 * Performance tracing, profiles, replays, PII and auto-session events stay disabled so this
 * diagnostic channel does not consume quota for routine widget activity.
 */
class NanoflowApplication : Application() {
  @Suppress("DEPRECATION")
  override fun onCreate() {
    super.onCreate()
    val dsn = BuildConfig.NANOFLOW_SENTRY_DSN.trim()
    if (dsn.isEmpty() || Build.FINGERPRINT.startsWith("robolectric", ignoreCase = true)) return
    SentryAndroid.init(this) { options ->
      options.dsn = dsn
      options.environment = if (BuildConfig.DEBUG) "development" else "production"
      options.isSendDefaultPii = false
      options.tracesSampleRate = null
      options.profileSessionSampleRate = null
      options.isEnableAutoSessionTracking = false
      options.isEnableUncaughtExceptionHandler = true
      options.isAnrEnabled = true
      options.anrTimeoutIntervalMillis = 5_000
      options.isReportHistoricalAnrs = false
    }
  }
}
