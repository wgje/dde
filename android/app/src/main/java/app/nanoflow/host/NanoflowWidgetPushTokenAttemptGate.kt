package app.nanoflow.host

import kotlinx.coroutines.sync.Mutex

internal enum class NanoflowWidgetPushTokenAttemptOutcome {
  ACQUIRED,
  UNCHANGED,
  RETRYABLE_FAILURE,
  PERMANENT_FAILURE,
  SKIPPED_IN_FLIGHT,
}

/** Token acquisition is shared across widgets. A failed SDK request need not run on each refresh. */
internal class NanoflowWidgetPushTokenAttemptGate(
  private val elapsedMs: () -> Long,
  private val failureCooldownMs: Long,
) {
  private val mutex = Mutex()
  private var retryAtMs: Long? = null
  private var cooldownOutcome = NanoflowWidgetPushTokenAttemptOutcome.RETRYABLE_FAILURE

  suspend fun run(
    attempt: suspend () -> NanoflowWidgetPushTokenAttemptOutcome,
  ): NanoflowWidgetPushTokenAttemptOutcome {
    if (!mutex.tryLock()) return NanoflowWidgetPushTokenAttemptOutcome.SKIPPED_IN_FLIGHT
    try {
      val retryAt = retryAtMs
      if (retryAt != null && elapsedMs() < retryAt) return cooldownOutcome
      val outcome = attempt()
      when (outcome) {
        NanoflowWidgetPushTokenAttemptOutcome.ACQUIRED,
        NanoflowWidgetPushTokenAttemptOutcome.UNCHANGED,
        -> retryAtMs = null
        NanoflowWidgetPushTokenAttemptOutcome.RETRYABLE_FAILURE,
        NanoflowWidgetPushTokenAttemptOutcome.PERMANENT_FAILURE,
        -> {
          cooldownOutcome = outcome
          retryAtMs = elapsedMs() + failureCooldownMs
        }
        NanoflowWidgetPushTokenAttemptOutcome.SKIPPED_IN_FLIGHT -> Unit
      }
      return outcome
    } finally {
      mutex.unlock()
    }
  }
}
