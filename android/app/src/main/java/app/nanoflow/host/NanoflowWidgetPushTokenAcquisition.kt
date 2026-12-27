package app.nanoflow.host

import com.google.firebase.installations.FirebaseInstallationsException
import kotlinx.coroutines.CancellationException

internal data class NanoflowWidgetPushTokenFailure(
  val code: String,
  val firebaseStatus: String?,
  val retryable: Boolean,
)

internal class NanoflowWidgetPushTokenRetryableException : IllegalStateException(
  "widget push token acquisition requires retry",
)

internal fun classifyNanoflowWidgetPushTokenFailure(error: Throwable): NanoflowWidgetPushTokenFailure {
  var current: Throwable? = error
  var depth = 0
  while (current != null && depth < 16) {
    if (current is FirebaseInstallationsException) {
      return when (current.status) {
        FirebaseInstallationsException.Status.BAD_CONFIG ->
          NanoflowWidgetPushTokenFailure("firebase-bad-config", "bad-config", false)
        FirebaseInstallationsException.Status.UNAVAILABLE ->
          NanoflowWidgetPushTokenFailure("firebase-unavailable", "unavailable", true)
        FirebaseInstallationsException.Status.TOO_MANY_REQUESTS ->
          NanoflowWidgetPushTokenFailure("firebase-too-many-requests", "too-many-requests", true)
        else -> NanoflowWidgetPushTokenFailure("firebase-token-error", "unknown", true)
      }
    }
    current = current.cause
    depth += 1
  }
  return NanoflowWidgetPushTokenFailure("firebase-token-error", null, true)
}

internal suspend fun acquireNanoflowWidgetPushToken(
  gate: NanoflowWidgetPushTokenAttemptGate,
  tokenProvider: suspend () -> String?,
  rememberToken: suspend (String) -> Boolean,
  onFailure: (NanoflowWidgetPushTokenFailure) -> Unit = {},
): NanoflowWidgetPushTokenAttemptOutcome = gate.run {
  val token = try {
    tokenProvider()
  } catch (cancelled: CancellationException) {
    throw cancelled
  } catch (error: Throwable) {
    val failure = classifyNanoflowWidgetPushTokenFailure(error)
    runCatching { onFailure(failure) }
    return@run if (failure.retryable) {
      NanoflowWidgetPushTokenAttemptOutcome.RETRYABLE_FAILURE
    } else {
      NanoflowWidgetPushTokenAttemptOutcome.PERMANENT_FAILURE
    }
  }
  if (token.isNullOrBlank()) {
    val failure = NanoflowWidgetPushTokenFailure("token-unavailable", null, true)
    runCatching { onFailure(failure) }
    return@run NanoflowWidgetPushTokenAttemptOutcome.RETRYABLE_FAILURE
  }
  try {
    if (rememberToken(token)) {
      NanoflowWidgetPushTokenAttemptOutcome.ACQUIRED
    } else {
      NanoflowWidgetPushTokenAttemptOutcome.UNCHANGED
    }
  } catch (cancelled: CancellationException) {
    throw cancelled
  } catch (_: Throwable) {
    val failure = NanoflowWidgetPushTokenFailure("token-persist-failed", null, true)
    runCatching { onFailure(failure) }
    NanoflowWidgetPushTokenAttemptOutcome.RETRYABLE_FAILURE
  }
}

internal suspend fun ensureNanoflowWidgetPushTokenForWorker(
  gate: NanoflowWidgetPushTokenAttemptGate,
  tokenProvider: suspend () -> String?,
  rememberToken: suspend (String) -> Boolean,
  onFailure: (NanoflowWidgetPushTokenFailure) -> Unit = {},
): Boolean {
  return when (acquireNanoflowWidgetPushToken(gate, tokenProvider, rememberToken, onFailure)) {
    NanoflowWidgetPushTokenAttemptOutcome.ACQUIRED -> true
    NanoflowWidgetPushTokenAttemptOutcome.UNCHANGED,
    NanoflowWidgetPushTokenAttemptOutcome.PERMANENT_FAILURE,
    NanoflowWidgetPushTokenAttemptOutcome.SKIPPED_IN_FLIGHT,
    -> false
    NanoflowWidgetPushTokenAttemptOutcome.RETRYABLE_FAILURE ->
      throw NanoflowWidgetPushTokenRetryableException()
  }
}
