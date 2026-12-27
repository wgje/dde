package app.nanoflow.host

import android.content.Context
import androidx.test.core.app.ApplicationProvider
import kotlinx.coroutines.runBlocking
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import kotlin.test.assertNotNull
import kotlin.test.assertTrue

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class NanoflowWidgetBackoffIsolationTest {
  @Test
  fun `concurrent success cannot clear an unexpired shared rate-limit backoff`() = runBlocking {
    val context: Context = ApplicationProvider.getApplicationContext()
    val store = NanoflowWidgetStore(
      context,
      context.getSharedPreferences("nanoflow-backoff-isolation", Context.MODE_PRIVATE),
    )
    val appWidgetId = 42
    try {
      store.seedWidgetBinding(
        WidgetBootstrapPayload(
          widgetToken = "widget-token-backoff",
          installationId = "installation-backoff",
          deviceId = "device-backoff",
          supabaseUrl = testWidgetSupabaseUrl(),
          bindingGeneration = 7,
          expiresAt = "2035-01-01T00:00:00Z",
          bootstrapNonce = "nonce-backoff",
          instanceId = "instance-backoff",
          hostInstanceId = appWidgetId.toString(),
        ),
        acceptedPushToken = null,
      )
      val rateLimited = store.beginAuthoritativeRefresh(appWidgetId)
      assertNotNull(store.commitAuthoritativeRefresh(
        rateLimited.ticket,
        NanoflowWidgetAuthoritativeRefreshCommit(
          summary = WidgetSummaryResponse(code = "RATE_LIMITED", retryAfterSeconds = 60),
          backoffSeconds = 60,
        ),
      ))
      assertTrue(store.isRateLimitBackoffActive())

      val concurrentSuccess = store.beginAuthoritativeRefresh(appWidgetId)
      assertNotNull(store.commitAuthoritativeRefresh(
        concurrentSuccess.ticket,
        NanoflowWidgetAuthoritativeRefreshCommit(
          summary = WidgetSummaryResponse(sourceState = "cloud-confirmed", trustState = "verified"),
          clearBackoff = true,
        ),
      ))
      assertTrue(store.isRateLimitBackoffActive())
    } finally {
      store.clearBindingState()
    }
  }
}
