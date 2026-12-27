package app.nanoflow.host

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import org.junit.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith

class NanoflowWidgetPushTokenAttemptGateTest {
  @Test
  fun `an overlapping refresh skips acquisition without delaying render`() = runBlocking {
    val gate = NanoflowWidgetPushTokenAttemptGate({ 0L }, 60_000L)
    val entered = CompletableDeferred<Unit>()
    val finish = CompletableDeferred<Unit>()
    var calls = 0
    val refresh = launch {
      val outcome = gate.run {
        calls++
        entered.complete(Unit)
        finish.await()
        NanoflowWidgetPushTokenAttemptOutcome.ACQUIRED
      }
      assertEquals(NanoflowWidgetPushTokenAttemptOutcome.ACQUIRED, outcome)
    }

    entered.await()
    assertEquals(
      NanoflowWidgetPushTokenAttemptOutcome.SKIPPED_IN_FLIGHT,
      gate.run { error("Duplicate SDK call") },
    )
    finish.complete(Unit)
    refresh.join()
    assertEquals(1, calls)
  }

  @Test
  fun `a failed acquisition retries at the cooldown boundary`() = runBlocking {
    var nowMs = 0L
    val gate = NanoflowWidgetPushTokenAttemptGate({ nowMs }, 60_000L)
    var calls = 0
    assertEquals(
      NanoflowWidgetPushTokenAttemptOutcome.RETRYABLE_FAILURE,
      gate.run {
        calls++
        NanoflowWidgetPushTokenAttemptOutcome.RETRYABLE_FAILURE
      },
    )

    nowMs = 59_999L
    assertEquals(
      NanoflowWidgetPushTokenAttemptOutcome.RETRYABLE_FAILURE,
      gate.run { error("Retry before cooldown expired") },
    )

    nowMs = 60_000L
    assertEquals(
      NanoflowWidgetPushTokenAttemptOutcome.ACQUIRED,
      gate.run { calls++; NanoflowWidgetPushTokenAttemptOutcome.ACQUIRED },
    )
    assertEquals(
      NanoflowWidgetPushTokenAttemptOutcome.ACQUIRED,
      gate.run { calls++; NanoflowWidgetPushTokenAttemptOutcome.ACQUIRED },
    )
    assertEquals(3, calls)
  }

  @Test
  fun `permanent configuration failure stays non-retryable during cooldown`() = runBlocking {
    var nowMs = 0L
    val gate = NanoflowWidgetPushTokenAttemptGate({ nowMs }, 60_000L)
    assertEquals(
      NanoflowWidgetPushTokenAttemptOutcome.PERMANENT_FAILURE,
      gate.run { NanoflowWidgetPushTokenAttemptOutcome.PERMANENT_FAILURE },
    )
    nowMs = 59_999L
    assertEquals(
      NanoflowWidgetPushTokenAttemptOutcome.PERMANENT_FAILURE,
      gate.run { error("Retry before permanent cooldown expired") },
    )
    nowMs = 60_000L
    assertEquals(
      NanoflowWidgetPushTokenAttemptOutcome.ACQUIRED,
      gate.run { NanoflowWidgetPushTokenAttemptOutcome.ACQUIRED },
    )
  }

  @Test
  fun `cancellation propagates and releases the acquisition gate`() = runBlocking {
    val gate = NanoflowWidgetPushTokenAttemptGate({ 0L }, 60_000L)
    assertFailsWith<CancellationException> {
      gate.run { throw CancellationException("Refresh cancelled") }
    }
    var calls = 0
    gate.run { calls++; NanoflowWidgetPushTokenAttemptOutcome.ACQUIRED }
    assertEquals(1, calls)
  }
}
