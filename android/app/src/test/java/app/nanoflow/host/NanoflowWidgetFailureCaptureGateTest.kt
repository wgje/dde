package app.nanoflow.host

import android.content.Context
import androidx.test.core.app.ApplicationProvider
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class NanoflowWidgetFailureCaptureGateTest {
  @Test
  fun `one failure signature is captured once per persisted cooldown`() {
    val context = ApplicationProvider.getApplicationContext<Context>()
    val preferences = context.getSharedPreferences("failure-capture-test", Context.MODE_PRIVATE)
    preferences.edit().clear().commit()
    var nowMs = 1_000L
    val gate = NanoflowWidgetFailureCaptureGate(preferences, { nowMs }, cooldownMs = 6_000L)

    assertTrue(gate.tryAcquire("push-token:firebase-auth-error"))
    assertFalse(gate.tryAcquire("push-token:firebase-auth-error"))
    assertTrue(gate.tryAcquire("push-token:firebase-unavailable"))

    nowMs = 7_000L
    assertTrue(gate.tryAcquire("push-token:firebase-auth-error"))
  }

  @Test
  fun `successful recovery clears only the matching failure family`() {
    val context = ApplicationProvider.getApplicationContext<Context>()
    val preferences = context.getSharedPreferences("failure-capture-reset-test", Context.MODE_PRIVATE)
    preferences.edit().clear().commit()
    val gate = NanoflowWidgetFailureCaptureGate(preferences, { 1_000L }, cooldownMs = 6_000L)

    assertTrue(gate.tryAcquire("push-token:firebase-auth-error"))
    assertTrue(gate.tryAcquire("summary:rate-limited"))

    gate.reset("push-token:")

    assertTrue(gate.tryAcquire("push-token:firebase-auth-error"))
    assertFalse(gate.tryAcquire("summary:rate-limited"))
  }

  @Test
  fun `bootstrap reports only fixed stage labels at most once per persisted cooldown`() {
    val context = ApplicationProvider.getApplicationContext<Context>()
    val preferences = context.getSharedPreferences("bootstrap-failure-capture-test", Context.MODE_PRIVATE)
    preferences.edit().clear().commit()
    var nowMs = 1_000L
    fun newGate() = NanoflowWidgetFailureCaptureGate(preferences, { nowMs }, cooldownMs = 6_000L)
    val captured = mutableListOf<String>()
    val capture: (Throwable, String) -> Unit = { payload, event ->
      assertEquals(event, payload.message)
      assertNull(payload.cause)
      assertTrue(payload.suppressed.isEmpty())
      captured.add(event)
    }

    val firstProcess = newGate()
    captureBoundedBootstrapFailure(firstProcess, NanoflowWidgetBootstrapFailureStage.CONSUME, capture)
    captureBoundedBootstrapFailure(newGate(), NanoflowWidgetBootstrapFailureStage.CONSUME, capture)
    captureBoundedBootstrapFailure(firstProcess, NanoflowWidgetBootstrapFailureStage.RECOVERY, capture)
    captureBoundedBootstrapFailure(firstProcess, NanoflowWidgetBootstrapFailureStage.RENDER, capture)
    nowMs = 7_000L
    captureBoundedBootstrapFailure(firstProcess, NanoflowWidgetBootstrapFailureStage.CONSUME, capture)

    assertEquals(listOf(
      "widget_bootstrap_callback_consume_failed",
      "widget_bootstrap_pending_recovery_failed",
      "widget_bootstrap_local_render_failed",
      "widget_bootstrap_callback_consume_failed",
    ), captured)
  }
}
