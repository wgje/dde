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
import androidx.work.await
import androidx.work.WorkerParameters
import androidx.work.workDataOf
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.CancellationException

internal const val MAX_WIDGET_FOCUS_REPLAY_ATTEMPTS = 8

/** Network-constrained, owner/generation-scoped recovery for Focus actions. */
class NanoflowWidgetFocusReplayWorker(
  context: Context,
  params: WorkerParameters,
) : CoroutineWorker(context, params) {
  override suspend fun doWork(): Result {
    val ownerDeviceId = inputData.getString(OWNER_DEVICE_ID) ?: return Result.failure()
    val bindingGeneration = inputData.getInt(BINDING_GENERATION_KEY, 0)
    if (bindingGeneration < 1) return Result.failure()
    return try {
      val outcome = batchRunnerForTest?.invoke(applicationContext, ownerDeviceId, bindingGeneration)
        ?: NanoflowWidgetDurableReplayCoordinator.recoverFocusBatch(
          applicationContext,
          ownerDeviceId,
          bindingGeneration,
        )
      NanoflowWidgetReplayEvidenceExporter.exportAfterWork(applicationContext)
      when {
        outcome.retryRequired -> Result.retry()
        outcome.remaining -> {
          if (enqueueContinuation(applicationContext, ownerDeviceId, bindingGeneration)) {
            Result.success()
          } else {
            NanoflowWidgetTelemetry.warn(
              "widget_focus_replay_continuation_failed",
              mapOf("attempt" to runAttemptCount),
            )
            Result.retry()
          }
        }
        else -> Result.success()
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
    private const val OWNER_DEVICE_ID = "ownerDeviceId"
    private const val BINDING_GENERATION_KEY = "bindingGeneration"
    internal const val UNIQUE_WORK_PREFIX = "nanoflow-focus-"

    /** Renew only current-owner Focus work after process death or a missed enqueue. */
    internal var storeFactoryForTest: ((Context) -> NanoflowWidgetStore)? = null
    internal var continuationEnqueuerForTest: (suspend (Context, String, Int) -> Unit)? = null
    internal var batchRunnerForTest: (suspend (Context, String, Int) -> NanoflowWidgetFocusReplayBatchResult)? = null

    /** Await enqueue persistence so an async WorkManager rejection becomes retry, not lost work. */
    internal suspend fun enqueueContinuation(
      context: Context,
      ownerDeviceId: String,
      bindingGeneration: Int,
    ): Boolean = try {
      continuationEnqueuerForTest?.invoke(context, ownerDeviceId, bindingGeneration)
        ?: scheduleContinuation(context, ownerDeviceId, bindingGeneration).await()
      true
    } catch (error: CancellationException) {
      throw error
    } catch (_: Exception) {
      false
    }

    internal suspend fun reschedulePending(context: Context) {
      val store = storeFactoryForTest?.invoke(context.applicationContext)
        ?: NanoflowWidgetStore(context.applicationContext)
      val binding = store.readBinding() ?: return
      store.retireInactiveReplayEvents(binding.deviceId, binding.bindingGeneration)
      val hasPending = store.readDurableReplayEvents().any { event ->
        event.kind == "focus-action" &&
          event.status in ACTIVE_FOCUS_REPLAY_STATES &&
          event.ownerDeviceId == binding.deviceId &&
          event.bindingGeneration == binding.bindingGeneration &&
          event.appWidgetInstanceId?.isNotBlank() == true &&
          isNetworkReplayableFocusAction(event.focusAction, event.taskId, event.targetIndex)
      }
      if (hasPending) schedule(context.applicationContext, binding.deviceId, binding.bindingGeneration).await()
    }

    internal fun schedule(context: Context, ownerDeviceId: String, bindingGeneration: Int): Operation =
      enqueue(context, ownerDeviceId, bindingGeneration, ExistingWorkPolicy.KEEP)

    /** Appends one continuation to the current chain; KEEP would lose this wake while a worker is ending. */
    internal fun scheduleContinuation(context: Context, ownerDeviceId: String, bindingGeneration: Int): Operation =
      enqueue(context, ownerDeviceId, bindingGeneration, ExistingWorkPolicy.APPEND_OR_REPLACE)

    private fun enqueue(
      context: Context,
      ownerDeviceId: String,
      bindingGeneration: Int,
      policy: ExistingWorkPolicy,
    ): Operation {
      val request = OneTimeWorkRequestBuilder<NanoflowWidgetFocusReplayWorker>()
        .setInputData(
          workDataOf(
            OWNER_DEVICE_ID to ownerDeviceId,
            BINDING_GENERATION_KEY to bindingGeneration,
          ),
        )
        .setConstraints(Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build())
        .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 10, TimeUnit.SECONDS)
        .build()
      return WorkManager.getInstance(context.applicationContext)
        .enqueueUniqueWork(uniqueWorkName(ownerDeviceId, bindingGeneration), policy, request)
    }

    internal fun uniqueWorkName(ownerDeviceId: String, bindingGeneration: Int): String =
      "$UNIQUE_WORK_PREFIX$ownerDeviceId-$bindingGeneration"
  }
}

private val ACTIVE_FOCUS_REPLAY_STATES = setOf("pending", "processing", "failed")
