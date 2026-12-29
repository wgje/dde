package app.nanoflow.host

import com.google.firebase.installations.FirebaseInstallationsException
import kotlinx.coroutines.CancellationException

internal data class NanoflowWidgetPushTokenFailure(
  val code: String,
  val firebaseStatus: String?,
  val retryable: Boolean,
  val cause: Throwable? = null,
)

internal class NanoflowWidgetPushTokenRetryableException(cause: Throwable? = null) :
  IllegalStateException("widget push token acquisition requires retry", cause)

internal class NanoflowWidgetPushTokenFailureException(
  val failure: NanoflowWidgetPushTokenFailure,
) : IllegalStateException("widget push token acquisition failed: ${failure.code}", failure.cause)

internal fun classifyNanoflowWidgetPushTokenFailure(error: Throwable): NanoflowWidgetPushTokenFailure {
  var current: Throwable? = error
  var depth = 0
  while (current != null && depth < 16) {
    if (current is FirebaseInstallationsException) {
      return when (current.status) {
        FirebaseInstallationsException.Status.BAD_CONFIG ->
          NanoflowWidgetPushTokenFailure("firebase-bad-config", "bad-config", false, current)
        FirebaseInstallationsException.Status.UNAVAILABLE ->
          NanoflowWidgetPushTokenFailure("firebase-unavailable", "unavailable", true, current)
        FirebaseInstallationsException.Status.TOO_MANY_REQUESTS ->
          NanoflowWidgetPushTokenFailure("firebase-too-many-requests", "too-many-requests", true, current)
        else -> NanoflowWidgetPushTokenFailure("firebase-token-error", "unknown", true, current)
      }
    }
    if (current.message?.contains("FIS_AUTH_ERROR", ignoreCase = true) == true) {
      return NanoflowWidgetPushTokenFailure("firebase-auth-error", "auth-error", true, current)
    }
    current = current.cause
    depth += 1
  }
  return NanoflowWidgetPushTokenFailure("firebase-token-error", null, true, error)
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
  } catch (error: Throwable) {
    val failure = NanoflowWidgetPushTokenFailure("token-persist-failed", null, true, error)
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
  var lastFailure: NanoflowWidgetPushTokenFailure? = null
  val outcome = acquireNanoflowWidgetPushToken(gate, tokenProvider, rememberToken) { failure ->
    lastFailure = failure
    onFailure(failure)
  }
  return when (outcome) {
    NanoflowWidgetPushTokenAttemptOutcome.ACQUIRED -> true
    NanoflowWidgetPushTokenAttemptOutcome.UNCHANGED,
    NanoflowWidgetPushTokenAttemptOutcome.PERMANENT_FAILURE,
    NanoflowWidgetPushTokenAttemptOutcome.SKIPPED_IN_FLIGHT,
    -> false
    NanoflowWidgetPushTokenAttemptOutcome.RETRYABLE_FAILURE ->
      throw NanoflowWidgetPushTokenRetryableException(lastFailure?.cause)
  }
}
