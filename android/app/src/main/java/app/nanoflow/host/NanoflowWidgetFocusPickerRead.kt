package app.nanoflow.host

import kotlinx.coroutines.CancellationException
import kotlinx.serialization.json.Json

internal suspend fun readWidgetFocusPickerPage(
  store: NanoflowWidgetStore,
  json: Json,
  appWidgetId: Int,
  after: String?,
  resolveSupabaseUrl: () -> String,
  isBindingExpired: (StoredWidgetBinding) -> Boolean,
  request: suspend (String, String, String) -> Pair<Int, String>,
): WidgetScopedFocusSessionPage? {
  if (store.ownerRecoveryRequired(appWidgetId)) {
    logFocusPickerReadFailure(appWidgetId, "owner-recovery-required")
    return null
  }
  if (store.isRateLimitBackoffActive()) {
    logFocusPickerReadFailure(appWidgetId, "rate-limit-backoff")
    return null
  }
  val scope = store.readFocusPickerScope(appWidgetId) ?: run {
    logFocusPickerReadFailure(appWidgetId, "binding-or-summary-unavailable")
    return null
  }
  if (isBindingExpired(scope.binding)) {
    logFocusPickerReadFailure(appWidgetId, "binding-expired-before-request")
    return null
  }
  val body = buildFocusSessionPageRequest(scope.instanceId, appWidgetId, after) ?: run {
    logFocusPickerReadFailure(appWidgetId, "invalid-page-cursor")
    return null
  }
  val (status, response) = try {
    request("${resolveSupabaseUrl()}/functions/v1/widget-summary", scope.binding.widgetToken, body)
  } catch (error: Exception) {
    if (error is CancellationException) throw error
    logFocusPickerReadFailure(appWidgetId, "transport-error", errorType = error.javaClass.simpleName)
    return null
  }
  if (status !in 200..299) {
    logFocusPickerReadFailure(appWidgetId, "http-error", statusCode = status)
    return null
  }
  val page = decodeFocusSessionPage(json, response, after) ?: run {
    logFocusPickerReadFailure(appWidgetId, "invalid-response-shape", statusCode = status)
    return null
  }
  if (isBindingExpired(scope.binding)) {
    logFocusPickerReadFailure(appWidgetId, "binding-expired-after-request", statusCode = status)
    return null
  }
  if (store.readFocusPickerScope(appWidgetId) != scope) {
    logFocusPickerReadFailure(appWidgetId, "binding-scope-changed", statusCode = status)
    return null
  }
  NanoflowWidgetTelemetry.info("widget_focus_picker_read_succeeded", mapOf(
    "appWidgetId" to appWidgetId,
    "statusCode" to status,
    "sessionCount" to page.sessions.size,
    "hasNextPage" to (page.nextAfter != null),
  ))
  return WidgetScopedFocusSessionPage(scope, page.sessions, page.nextAfter)
}

private fun logFocusPickerReadFailure(
  appWidgetId: Int,
  reason: String,
  statusCode: Int? = null,
  errorType: String? = null,
) {
  NanoflowWidgetTelemetry.warn("widget_focus_picker_read_failed", mapOf(
    "appWidgetId" to appWidgetId,
    "reason" to reason,
    "statusCode" to statusCode,
    "errorType" to errorType,
  ))
}
