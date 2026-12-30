package app.nanoflow.host

import kotlinx.coroutines.CancellationException
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonObject

internal fun widgetFocusRemoteAction(action: String?): String? = when (action) {
  NanoflowWidgetActionFactory.FOCUS_ACTION_COMPLETE -> "complete-front"
  NanoflowWidgetActionFactory.FOCUS_ACTION_WAIT_PRESET -> "wait-front"
  "promote-secondary" -> action
  else -> null
}

internal class WidgetFocusTargetChanged : IllegalStateException("Focus action target changed")

internal enum class WidgetFocusRemoteOutcome {
  CONFIRMED, RETRY, REJECTED;

  fun failureReason(action: String): String = if (this == REJECTED) "$action-rejected" else "$action-retry"
}

internal suspend fun runRemote(submit: suspend () -> Boolean): WidgetFocusRemoteOutcome = try {
  if (submit()) WidgetFocusRemoteOutcome.CONFIRMED else WidgetFocusRemoteOutcome.RETRY
} catch (_: WidgetFocusTargetChanged) {
  WidgetFocusRemoteOutcome.REJECTED
} catch (error: CancellationException) {
  throw error
} catch (_: Exception) {
  WidgetFocusRemoteOutcome.RETRY
}

internal fun widgetFocusErrorCode(body: String): String? = runCatching {
  (Json.parseToJsonElement(body).jsonObject["code"] as? JsonPrimitive)?.contentOrNull
}.getOrNull()

internal fun isTerminalWidgetFocusTargetChange(status: Int, body: String): Boolean {
  val code = widgetFocusErrorCode(body) ?: return false
  return when (code) {
    "FOCUS_TARGET_CHANGED", "FOCUS_SESSION_MISMATCH", "ALREADY_FRONT", "OPERATION_ID_CONFLICT",
    "BINDING_GENERATION_MISMATCH", "FOCUS_SESSION_REVISION_CHANGED" -> status == 409
    "FOCUS_TARGET_NOT_FOUND", "SECONDARY_TASK_NOT_FOUND" -> status == 404
    "INVALID_TASK_ID", "INVALID_WAIT_MINUTES", "INVALID_SESSION_STATE", "INVALID_FOCUS_SESSION_ID",
    "INVALID_BINDING_GENERATION", "INVALID_OPERATION_ID", "OPERATION_ID_REQUIRED",
    "INVALID_ACTION_PAYLOAD", "INVALID_ACTION_TIMESTAMP" -> status == 400
    else -> false
  }
}

internal fun isTerminalWidgetFocusReceipt(status: Int, body: String): Boolean =
  isTerminalWidgetFocusTargetChange(status, body)

/** A successful apply must acknowledge the exact durable operation before it can be settled. */
internal fun isExactWidgetFocusApplyAck(body: String, operationId: String?, action: String, taskId: String): Boolean {
  if (operationId.isNullOrBlank()) return false
  val result = runCatching { Json.parseToJsonElement(body).jsonObject }.getOrNull() ?: return false
  return result["ok"] == JsonPrimitive(true) && result["operationId"] == JsonPrimitive(operationId) &&
    result["action"] == JsonPrimitive(action) && result["taskId"] == JsonPrimitive(taskId) &&
    (result["receiptOnly"] == null || result["receiptOnly"] == JsonPrimitive(false))
}

/** A missing receipt is the only replay result that permits a new application attempt. */
internal fun classifyWidgetFocusReceipt(
  status: Int,
  body: String,
  event: NanoflowWidgetReplayEvent,
  action: String,
): NanoflowWidgetFocusMutationDelivery? {
  if (status == 400 && isTerminalWidgetFocusTargetChange(status, body)) {
    return NanoflowWidgetFocusMutationDelivery.ToastOnly(R.string.nanoflow_widget_focus_promote_failed_toast)
  }
  val result = runCatching { Json.parseToJsonElement(body).jsonObject }.getOrNull()
    ?: return NanoflowWidgetFocusMutationDelivery.NoPublication()
  if (result["operationId"] != JsonPrimitive(event.operationId) || result["receiptOnly"] != JsonPrimitive(true)) {
    return NanoflowWidgetFocusMutationDelivery.NoPublication()
  }
  if (status == 200 && result["ok"] == JsonPrimitive(true) && result["action"] == JsonPrimitive(action) &&
    result["taskId"] == JsonPrimitive(event.taskId)
  ) return NanoflowWidgetFocusMutationDelivery.NoPublication(remoteConfirmed = true)

  val code = (result["code"] as? JsonPrimitive)?.contentOrNull
  if (status == 404 && code == "RECEIPT_NOT_FOUND") return null
  if (status == 409 && code == "OPERATION_ID_CONFLICT") {
    return NanoflowWidgetFocusMutationDelivery.ToastOnly(R.string.nanoflow_widget_focus_promote_failed_toast)
  }
  if (isTerminalWidgetFocusReceipt(status, body)) {
    return NanoflowWidgetFocusMutationDelivery.ToastOnly(R.string.nanoflow_widget_focus_promote_failed_toast)
  }
  return NanoflowWidgetFocusMutationDelivery.NoPublication()
}
