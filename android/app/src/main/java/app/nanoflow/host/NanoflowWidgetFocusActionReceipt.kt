package app.nanoflow.host

import java.time.Duration
import java.time.Instant
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonPrimitive

/**
 * Validates the deployed widget-focus-action response contract.
 *
 * Success receipts from apply_widget_focus_action currently contain ok/action/taskId
 * (plus canonical focus fields) and intentionally do not require operationId. If a
 * receipt supplies operationId, it must still match the original event. A malformed
 * 2xx response remains retryable with the original operationId; only a matching
 * business receipt may terminalize a durable focus event.
 */
internal fun classifyWidgetFocusActionReceipt(
  statusCode: Int,
  body: String,
  expectedAction: String,
  expectedTaskId: String,
  expectedOperationId: String? = null,
  expectedWaitMinutes: Int? = null,
): NanoflowWidgetFocusReplayDisposition {
  val receipt = parseFocusReceipt(body)
  val receiptOperationId = receipt?.stringField("operationId")
  if (
    receiptOperationId != null && expectedOperationId != null &&
    receiptOperationId != expectedOperationId
  ) {
    return NanoflowWidgetFocusReplayDisposition.RETRY
  }

  if (statusCode in 200..299) {
    val confirmed = receipt != null &&
      receipt.booleanField("ok") == true &&
      receipt.stringField("action") == expectedAction &&
      receipt.stringField("taskId") == expectedTaskId &&
      (expectedAction != "wait-front" ||
        hasMatchingWaitWindow(receipt, expectedWaitMinutes))
    return if (confirmed) {
      NanoflowWidgetFocusReplayDisposition.CONFIRMED
    } else {
      NanoflowWidgetFocusReplayDisposition.RETRY
    }
  }

  if (statusCode == 408 || statusCode == 425 || statusCode == 429 || statusCode in 500..599) {
    return NanoflowWidgetFocusReplayDisposition.RETRY
  }
  return NanoflowWidgetFocusReplayDisposition.REJECTED
}

internal fun logWidgetFocusActionDelivery(
  telemetryName: String,
  appWidgetId: Int,
  taskId: String,
  waitMinutes: Int?,
  statusCode: Int,
  delivery: NanoflowWidgetFocusReplayDisposition,
) {
  if (delivery == NanoflowWidgetFocusReplayDisposition.CONFIRMED) {
    NanoflowWidgetTelemetry.info(
      "${telemetryName}_success",
      mapOf(
        "appWidgetId" to appWidgetId,
        "taskId" to NanoflowWidgetTelemetry.redactId(taskId),
        "waitMinutes" to waitMinutes,
      ),
    )
    return
  }
  NanoflowWidgetTelemetry.warn(
    "${telemetryName}_failure",
    mapOf(
      "appWidgetId" to appWidgetId,
      "taskId" to NanoflowWidgetTelemetry.redactId(taskId),
      "reason" to if (delivery == NanoflowWidgetFocusReplayDisposition.RETRY) "receipt-unconfirmed" else "remote-rejected",
      "statusCode" to statusCode,
    ),
  )
}

private fun parseFocusReceipt(body: String): JsonObject? =
  runCatching { Json.parseToJsonElement(body) as? JsonObject }.getOrNull()

private fun JsonObject.stringField(name: String): String? =
  this[name]?.let { runCatching { it.jsonPrimitive.contentOrNull }.getOrNull() }

private fun JsonObject.booleanField(name: String): Boolean? =
  this[name]?.let { runCatching { it.jsonPrimitive.booleanOrNull }.getOrNull() }

private fun hasMatchingWaitWindow(receipt: JsonObject, expectedWaitMinutes: Int?): Boolean {
  val waitEndAt = receipt.stringField("waitEndAt")?.let { value ->
    runCatching { Instant.parse(value) }.getOrNull()
  } ?: return false
  if (expectedWaitMinutes == null) return true
  val updatedAt = receipt.stringField("updatedAt")?.let { value ->
    runCatching { Instant.parse(value) }.getOrNull()
  } ?: return false
  val seconds = Duration.between(updatedAt, waitEndAt).seconds
  val expectedSeconds = expectedWaitMinutes.toLong() * 60L
  return seconds in (expectedSeconds - 90L)..(expectedSeconds + 90L)
}