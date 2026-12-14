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
import androidx.work.workDataOf
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.CancellationException

internal const val MAX_WIDGET_FOCUS_REPLAY_ATTEMPTS = 8

/** Network-constrained recovery for Focus actions persisted while the network was unavailable. */
class NanoflowWidgetFocusReplayWorker(
  context: Context,
  params: WorkerParameters,
) : CoroutineWorker(context, params) {
  override suspend fun doWork(): Result {
    val eventId = inputData.getString(EVENT_ID) ?: return Result.failure()
    return try {
      if (NanoflowWidgetDurableReplayCoordinator.recoverFocusAction(applicationContext, eventId)) {
        Result.retry()
      } else {
        Result.success()
      }
    } catch (error: CancellationException) {
      throw error
    } catch (error: Exception) {
      NanoflowWidgetTelemetry.warn(
        "widget_focus_replay_worker_failed",
        mapOf("attempt" to runAttemptCount, "errorType" to error.javaClass.simpleName),
        error,
      )
      if (runAttemptCount < MAX_WIDGET_FOCUS_REPLAY_ATTEMPTS) Result.retry() else Result.failure()
    }
  }

  companion object {
    private const val EVENT_ID = "eventId"
    internal const val UNIQUE_WORK_PREFIX = "nanoflow-focus-"

    /** Renew only current-owner Focus work after process death or a missed enqueue. */
    internal var storeFactoryForTest: ((Context) -> NanoflowWidgetStore)? = null

    internal suspend fun reschedulePending(context: Context) {
      val store = storeFactoryForTest?.invoke(context.applicationContext)
        ?: NanoflowWidgetStore(context.applicationContext)
      val binding = store.readBinding() ?: return
      val pending = store.readDurableReplayEvents().filter { event ->
        event.kind == "focus-action" &&
          event.status in ACTIVE_FOCUS_REPLAY_STATES &&
          event.ownerDeviceId == binding.deviceId &&
          event.bindingGeneration == binding.bindingGeneration &&
          isNetworkReplayableFocusAction(event.focusAction, event.taskId)
      }
      pending.forEach { event -> schedule(context.applicationContext, event.eventId) }
    }

    internal fun schedule(context: Context, eventId: String): Operation {
      val request = OneTimeWorkRequestBuilder<NanoflowWidgetFocusReplayWorker>()
        .setInputData(workDataOf(EVENT_ID to eventId))
        .setConstraints(Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build())
        .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 10, TimeUnit.SECONDS)
        .build()
      return WorkManager.getInstance(context.applicationContext)
        .enqueueUniqueWork("$UNIQUE_WORK_PREFIX$eventId", ExistingWorkPolicy.KEEP, request)
    }
  }
}

private val ACTIVE_FOCUS_REPLAY_STATES = setOf("pending", "processing", "failed")