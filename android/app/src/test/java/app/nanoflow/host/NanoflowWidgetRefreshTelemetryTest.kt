package app.nanoflow.host

import android.content.Context
import androidx.test.core.app.ApplicationProvider
import kotlinx.coroutines.runBlocking
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import kotlin.test.assertEquals

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class NanoflowWidgetRefreshTelemetryTest {
  private val context: Context = ApplicationProvider.getApplicationContext()

  @Test
  fun `refresh telemetry state distinguishes unbound fallback from a bound summary`() = runBlocking {
    val store = NanoflowWidgetStore(
      context,
      context.getSharedPreferences("nanoflow-refresh-telemetry", Context.MODE_PRIVATE),
    )
    val repository = NanoflowWidgetRepository(context, store)
    assertEquals(
      NanoflowWidgetRefreshTelemetryState("unbound", "WIDGET_BOOTSTRAP_REQUIRED"),
      repository.readRefreshTelemetryState(77),
    )

    store.seedWidgetBinding(
      WidgetBootstrapPayload(
        widgetToken = "widget-token-refresh",
        installationId = "installation-refresh",
        deviceId = "device-refresh",
        supabaseUrl = testWidgetSupabaseUrl(),
        bindingGeneration = 1,
        expiresAt = "2035-01-01T00:00:00Z",
        bootstrapNonce = "nonce-refresh",
        instanceId = "instance-refresh",
        hostInstanceId = "77",
      ),
      acceptedPushToken = null,
    )
    store.ensureInstanceId(78)
    assertEquals(
      NanoflowWidgetRefreshTelemetryState("registration-required", "INSTANCE_NOT_ACTIVE"),
      repository.readRefreshTelemetryState(78),
    )
    val start = store.beginAuthoritativeRefresh(77)
    store.commitAuthoritativeRefresh(
      start.ticket,
      NanoflowWidgetAuthoritativeRefreshCommit(
        summary = WidgetSummaryResponse(code = "WIDGET_REFRESH_DISABLED"),
      ),
    )
    assertEquals(
      NanoflowWidgetRefreshTelemetryState("bound", "WIDGET_REFRESH_DISABLED"),
      repository.readRefreshTelemetryState(77),
    )
    val rejected = store.beginAuthoritativeRefresh(77)
    store.commitAuthoritativeRefresh(
      rejected.ticket,
      NanoflowWidgetAuthoritativeRefreshCommit(
        summary = WidgetSummaryResponse(trustState = "auth-required", code = "INSTANCE_BINDING_MISMATCH"),
      ),
    )
    assertEquals(
      NanoflowWidgetRefreshTelemetryState("registration-required", "INSTANCE_BINDING_MISMATCH"),
      repository.readRefreshTelemetryState(77),
    )
    assertEquals(
      NanoflowWidgetRefreshTelemetryState("recovery-required", "WIDGET_BOOTSTRAP_REQUIRED"),
      resolveWidgetRefreshTelemetryState(
        recoveryRequired = true,
        bindingPresent = true,
        bindingExpired = false,
        summaryCode = "RATE_LIMITED",
      ),
    )
    assertEquals(
      NanoflowWidgetRefreshTelemetryState("expired", "WIDGET_BOOTSTRAP_REQUIRED"),
      resolveWidgetRefreshTelemetryState(
        recoveryRequired = false,
        bindingPresent = true,
        bindingExpired = true,
        summaryCode = null,
      ),
    )
    assertEquals(
      NanoflowWidgetRefreshTelemetryState("bound", "UNKNOWN"),
      resolveWidgetRefreshTelemetryState(
        recoveryRequired = false,
        bindingPresent = true,
        bindingExpired = false,
        summaryCode = "unsafe code value",
      ),
    )
  }
}
