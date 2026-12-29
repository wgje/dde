package app.nanoflow.host

import com.google.firebase.installations.FirebaseInstallationsException
import java.io.IOException
import kotlinx.coroutines.runBlocking
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertTrue

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class NanoflowWidgetPushTokenAcquisitionTest {
  @Test
  fun `bad Firebase configuration is classified as permanent with a safe status`() {
    val failure = classifyNanoflowWidgetPushTokenFailure(
      FirebaseInstallationsException(
        "fixture config error",
        FirebaseInstallationsException.Status.BAD_CONFIG,
      ),
    )
    assertFalse(failure.retryable)
    assertEquals("firebase-bad-config", failure.code)
    assertEquals("bad-config", failure.firebaseStatus)
  }

  @Test
  fun `transient Firebase failures remain retryable`() {
    for (status in listOf(
      FirebaseInstallationsException.Status.UNAVAILABLE,
      FirebaseInstallationsException.Status.TOO_MANY_REQUESTS,
    )) {
      val failure = classifyNanoflowWidgetPushTokenFailure(
        FirebaseInstallationsException("fixture transient error", status),
      )
      assertTrue(failure.retryable)
    }
  }

  @Test
  fun `FIS auth failures keep a stable code and original cause`() {
    val error = IOException("java.util.concurrent.ExecutionException: java.io.IOException: FIS_AUTH_ERROR")
    val failure = classifyNanoflowWidgetPushTokenFailure(error)
    assertEquals("firebase-auth-error", failure.code)
    assertEquals("auth-error", failure.firebaseStatus)
    assertTrue(failure.retryable)
    assertEquals(error, failure.cause)
  }

  @Test
  fun `a newly persisted token schedules exactly one repair path`() = runBlocking {
    val gate = NanoflowWidgetPushTokenAttemptGate({ 0L }, 60_000L)
    var remembered = ""
    val persistedNew = ensureNanoflowWidgetPushTokenForWorker(
      gate = gate,
      tokenProvider = { "synthetic-fcm-token" },
      rememberToken = { token -> remembered = token; true },
    )
    assertTrue(persistedNew)
    assertEquals("synthetic-fcm-token", remembered)
  }

  @Test
  fun `retryable token acquisition failures throw for WorkManager retry`() = runBlocking {
    val gate = NanoflowWidgetPushTokenAttemptGate({ 0L }, 60_000L)
    var reported: NanoflowWidgetPushTokenFailure? = null
    assertFailsWith<NanoflowWidgetPushTokenRetryableException> {
      ensureNanoflowWidgetPushTokenForWorker(
        gate = gate,
        tokenProvider = {
          throw FirebaseInstallationsException(
            "fixture provider unavailable",
            FirebaseInstallationsException.Status.UNAVAILABLE,
          )
        },
        rememberToken = { error("must not persist without a token") },
        onFailure = { reported = it },
      )
    }
    assertEquals("firebase-unavailable", reported?.code)
    assertTrue(reported?.retryable == true)
  }

  @Test
  fun `permanent token configuration failures stay contained without retry`() = runBlocking {
    val gate = NanoflowWidgetPushTokenAttemptGate({ 0L }, 60_000L)
    var reported: NanoflowWidgetPushTokenFailure? = null
    val persistedNew = ensureNanoflowWidgetPushTokenForWorker(
      gate = gate,
      tokenProvider = {
        throw FirebaseInstallationsException(
          "fixture bad config",
          FirebaseInstallationsException.Status.BAD_CONFIG,
        )
      },
      rememberToken = { error("must not persist without a token") },
      onFailure = { reported = it },
    )
    assertFalse(persistedNew)
    assertEquals("firebase-bad-config", reported?.code)
    assertFalse(reported?.retryable ?: true)
  }

  @Test
  fun `an already pending token does not enqueue another repair worker`() = runBlocking {
    val gate = NanoflowWidgetPushTokenAttemptGate({ 0L }, 60_000L)
    val persistedNew = ensureNanoflowWidgetPushTokenForWorker(
      gate = gate,
      tokenProvider = { "synthetic-fcm-token" },
      rememberToken = { false },
    )
    assertFalse(persistedNew)
  }
}
