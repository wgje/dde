package app.nanoflow.host

import java.nio.file.Files
import java.nio.file.Path
import kotlin.test.Test
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class NanoflowSentryConfigContractTest {
  @Test
  fun `native Sentry is opt in and quota conservative`() {
    val manifest = read("src/main/AndroidManifest.xml")
    val application = read("src/main/java/app/nanoflow/host/NanoflowApplication.kt")
    val gradle = read("build.gradle.kts")

    assertTrue(manifest.contains("android:name=\".NanoflowApplication\""))
    assertTrue(manifest.contains("android:name=\"io.sentry.auto-init\""))
    assertTrue(manifest.contains("android:value=\"false\""))
    assertTrue(gradle.contains("implementation(\"io.sentry:sentry-android:8.66.0\")"))
    assertTrue(gradle.contains("buildConfigField(\"String\", \"NANOFLOW_SENTRY_DSN\""))
    assertFalse(manifest.contains("io.sentry.dsn"))
    assertTrue(application.contains("BuildConfig.NANOFLOW_SENTRY_DSN"))
    assertTrue(application.contains("isSendDefaultPii = false"))
    assertTrue(application.contains("tracesSampleRate = null"))
    assertTrue(application.contains("profileSessionSampleRate = null"))
    assertTrue(application.contains("isEnableAutoSessionTracking = false"))
    assertTrue(application.contains("isEnableUncaughtExceptionHandler = true"))
    assertTrue(application.contains("isAnrEnabled = true"))
  }

  private fun read(relative: String): String {
    val candidates = listOf(
      Path.of(relative),
      Path.of("app/$relative"),
      Path.of("android/app/$relative"),
    )
    return candidates.firstOrNull(Files::exists)?.toFile()?.readText()
      ?: error("Missing source: $relative")
  }
}