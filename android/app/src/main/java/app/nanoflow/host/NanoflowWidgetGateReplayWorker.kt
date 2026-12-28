package app.nanoflow.host

import android.content.Context
import androidx.work.BackoffPolicy
import androidx.work.Constraints
import androidx.work.CoroutineWorker
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.Operation
import androidx.work.WorkManager
import androidx.work.WorkerParameters
import androidx.work.await
import androidx.work.workDataOf
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.CancellationException
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive

internal const val MAX_WIDGET_GATE_ATTEMPTS = 8

internal enum class WidgetGateDelivery {
  CONFIRMED, RETRY, REJECTED, UNCONFIRMED;

  fun settlement(attempts: Int): WidgetGateSettlement = when {
    this == CONFIRMED -> WidgetGateSettlement(this, "finished", null)
    this == REJECTED -> WidgetGateSettlement(this, "rejected", "gate action was rejected")
    attempts >= MAX_WIDGET_GATE_ATTEMPTS ->
      WidgetGateSettlement(UNCONFIRMED, "needs-review", "gate replay retry budget exhausted without a receipt")
    else -> WidgetGateSettlement(this, "failed", "gate action awaits delivery")
  }
}

internal data class WidgetGateSettlement(val delivery: WidgetGateDelivery, val status: String, val error: String?)

internal fun widgetGateAction(value: String?): BlackBoxEntryAction? = when (value) {
  NanoflowWidgetActionFactory.GATE_ACTION_READ -> BlackBoxEntryAction.READ
  NanoflowWidgetActionFactory.GATE_ACTION_COMPLETE -> BlackBoxEntryAction.COMPLETE
  else -> null
}

internal fun classifyWidgetGateDelivery(
  status: Int,
  body: String,
  entryId: String,
  action: BlackBoxEntryAction,
  operationId: String,
): WidgetGateDelivery = when (status) {
  in 200..299 -> {
    val confirmed = runCatching {
      val result = Json.parseToJsonElement(body).jsonObject
      result["ok"]?.jsonPrimitive?.booleanOrNull == true &&
        result["entryId"]?.jsonPrimitive?.contentOrNull == entryId &&
        result["action"]?.jsonPrimitive?.contentOrNull == action.wireValue &&
        result["operationId"]?.jsonPrimitive?.contentOrNull == operationId
    }.getOrDefault(false)
    if (confirmed) WidgetGateDelivery.CONFIRMED else WidgetGateDelivery.RETRY
  }
  408, 425, 429, in 500..599 -> WidgetGateDelivery.RETRY
  else -> WidgetGateDelivery.REJECTED
}

internal suspend fun NanoflowWidgetStore.projectPendingWidgetGateActions(
  summary: WidgetSummaryResponse,
  appWidgetId: Int,
  binding: StoredWidgetBinding,
): WidgetSummaryResponse {
  if (summary.blackBox.pendingCount <= 0) return summary
  val instanceId = readInstanceId(appWidgetId) ?: return summary
  val events = try {
    readDurableReplayEvents()
  } catch (error: CancellationException) {
    throw error
  } catch (error: Exception) {
    // A damaged replay journal remains available for inspection. Keep the cloud snapshot readable.
    NanoflowWidgetTelemetry.warn("widget_gate_recovery_projection_failed", mapOf("appWidgetId" to appWidgetId), error)
    return summary
  }
  return projectPendingWidgetGateActions(summary, events, appWidgetId, instanceId, binding)
}

/** Projects only current, unresolved Gate writes onto the latest displayed snapshot. */
internal fun projectPendingWidgetGateActions(
  summary: WidgetSummaryResponse,
  events: List<NanoflowWidgetReplayEvent>,
  appWidgetId: Int,
  instanceId: String,
  binding: StoredWidgetBinding,
): WidgetSummaryResponse {
  var blackBox = summary.blackBox
  for (event in events) {
    if (event.appWidgetId != appWidgetId || event.appWidgetInstanceId != instanceId ||
      event.ownerDeviceId != binding.deviceId || event.bindingGeneration != binding.bindingGeneration ||
      event.kind != "gate-action" || event.status !in activeGateReplayStates
    ) continue
    val entryId = event.entryId ?: continue
    val action = widgetGateAction(event.gateAction) ?: continue
    val entries = resolveRenderableGateEntriesForBlackBox(blackBox, privacyMode = true)
    val index = entries.indexOfFirst { it.entryId == entryId }.coerceAtLeast(0)
    val patch = buildOptimisticBlackBoxActionPatch(blackBox, entryId, action, entries, index, entryId)
    if (patch != null) blackBox = patch.blackBox
  }
  return if (blackBox === summary.blackBox) summary else summary.copy(blackBox = blackBox)
}

private val activeGateReplayStates = setOf("pending", "processing", "failed")

class NanoflowWidgetGateReplayWorker(context: Context, params: WorkerParameters) : CoroutineWorker(context, params) {
  override suspend fun doWork(): Result {
    val eventId = inputData.getString(EVENT_ID) ?: return Result.failure()
    return try {
      if (NanoflowWidgetDurableReplayCoordinator.recoverGateEvent(applicationContext, eventId)) Result.retry()
      else Result.success()
    } catch (error: CancellationException) {
      throw error
    } catch (error: Exception) {
      NanoflowWidgetTelemetry.warn("widget_gate_recovery_failed", mapOf("attempt" to runAttemptCount), error)
      if (runAttemptCount < MAX_WIDGET_GATE_ATTEMPTS) Result.retry() else Result.failure()
    }
  }

  companion object {
    private const val EVENT_ID = "eventId"

    // A process may stop after DataStore commits the action but before WorkManager records it.
    // Renew only the current binding's missing work when the periodic widget job runs.
    internal suspend fun reschedulePending(context: Context) {
      val store = NanoflowWidgetStore(context)
      val binding = store.readBinding() ?: return
      val events = store.readDurableReplayEvents()
      // Legacy navigation events without an instance id cannot be safely replayed after a
      // widget incarnation change. Retire them with explicit evidence instead of parking them.
      val legacyNavigation = events.filter { event ->
        event.kind == "gate-navigation" && event.appWidgetInstanceId.isNullOrBlank() &&
          event.status in activeGateReplayStates &&
          event.ownerDeviceId == binding.deviceId && event.bindingGeneration == binding.bindingGeneration
      }
      for (event in legacyNavigation) {
        val claimed = store.takeoverDurableReplayEvents(binding.deviceId, binding.bindingGeneration, event.eventId)
          .singleOrNull()
          ?.let { store.claimDurableReplayEvent(it) }
        if (claimed != null) {
          store.updateDurableReplayEvent(
            claimed.eventId,
            "rejected",
            "legacy gate-navigation missing instance id; retired without replay",
          )
          NanoflowWidgetTelemetry.warn(
            "widget_gate_navigation_legacy_retired",
            mapOf("appWidgetId" to event.appWidgetId),
          )
        }
      }
      val scheduled = events.filter { event ->
        event.appWidgetInstanceId != null && event.status in activeGateReplayStates &&
          event.ownerDeviceId == binding.deviceId && event.bindingGeneration == binding.bindingGeneration &&
          when (event.kind) {
            "gate-action" -> widgetGateAction(event.gateAction) != null && !event.entryId.isNullOrBlank()
            "gate-navigation" -> true
            else -> false
          }
      }
      for (event in scheduled) {
        schedule(context, event.eventId, requiresNetwork = event.kind == "gate-action").await()
      }
    }

    internal fun schedule(context: Context, eventId: String, requiresNetwork: Boolean = true): Operation {
      val request = OneTimeWorkRequestBuilder<NanoflowWidgetGateReplayWorker>()
        .setInputData(workDataOf(EVENT_ID to eventId))
        .setConstraints(
          Constraints.Builder()
            .setRequiredNetworkType(if (requiresNetwork) NetworkType.CONNECTED else NetworkType.NOT_REQUIRED)
            .build(),
        )
        .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 10, TimeUnit.SECONDS)
        .build()
      return WorkManager.getInstance(context).enqueueUniqueWork("nanoflow-gate-$eventId", ExistingWorkPolicy.KEEP, request)
    }
  }
}
