package app.nanoflow.host

import android.content.Context
import androidx.test.core.app.ApplicationProvider
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import kotlin.test.assertFalse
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
}
