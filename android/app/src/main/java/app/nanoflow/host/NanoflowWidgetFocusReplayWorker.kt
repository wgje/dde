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
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope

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
    val manualWake = inputData.getBoolean(MANUAL_WAKE_KEY, false)
    val recoveryWake = inputData.getBoolean(RECOVERY_WAKE_KEY, false)
    val recoveryOperationId = inputData.getString(RECOVERY_OPERATION_ID_KEY)
    val operationScopedRecoveryWake = recoveryWake && recoveryOperationId != null
    return try {
      if (recoveryWake) {
        val store = storeFactoryForTest?.invoke(applicationContext) ?: NanoflowWidgetStore(applicationContext)
        val binding = store.readBinding() ?: return Result.success()
        if (binding.deviceId != ownerDeviceId || binding.bindingGeneration != bindingGeneration) {
          return Result.success()
        }
        // Old persisted recovery work has no operation ID and can still wake the current queue.
        if (store.pendingFocusReplay(binding).none { recoveryOperationId == null || it.operationId == recoveryOperationId }) {
          return Result.success()
        }
      }
      val outcome = batchRunnerForTest?.invoke(applicationContext, ownerDeviceId, bindingGeneration)
        ?: NanoflowWidgetDurableReplayCoordinator.recoverFocusBatch(
          applicationContext,
          ownerDeviceId,
          bindingGeneration,
        )
      NanoflowWidgetReplayEvidenceExporter.exportAfterWork(applicationContext)
      when {
        manualWake -> {
          if (outcome.retryRequired || outcome.remaining) schedule(applicationContext, ownerDeviceId, bindingGeneration).await()
          Result.success()
        }
        outcome.retryRequired -> Result.retry()
        outcome.remaining -> {
          if (enqueueContinuation(applicationContext, ownerDeviceId, bindingGeneration)) {
            // A scoped wake must remain unfinished while any backlog remains, even if another
            // primary continuation was queued. Its next run exits immediately once its own
            // operation is no longer pending.
            if (operationScopedRecoveryWake) Result.retry() else Result.success()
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
      NanoflowSentry.captureUnexpected(error, "widget_focus_replay_worker_failed")
      NanoflowWidgetTelemetry.warn(
        "widget_focus_replay_worker_failed",
        mapOf("attempt" to runAttemptCount, "errorType" to error.javaClass.simpleName),
        error,
      )
      if (!manualWake && runAttemptCount < MAX_WIDGET_FOCUS_REPLAY_ATTEMPTS) Result.retry() else Result.failure()
    }
  }

  companion object {
    private const val OWNER_DEVICE_ID = "ownerDeviceId"
    private const val BINDING_GENERATION_KEY = "bindingGeneration"
    private const val MANUAL_WAKE_KEY = "manualWake"
    private const val RECOVERY_WAKE_KEY = "recoveryWake"
    private const val RECOVERY_OPERATION_ID_KEY = "recoveryOperationId"
    private const val RECOVERY_WAKE_DELAY_SECONDS = 30L
    // WorkManager KEEP retains the persisted backoff policy. Give the new schedule its own
    // name so an older exponential-backoff chain cannot block the same durable journal.
    internal const val UNIQUE_WORK_PREFIX = "nanoflow-focus-v2-"

    /** Renew only current-owner Focus work after process death or a missed enqueue. */
    internal var storeFactoryForTest: (suspend (Context) -> NanoflowWidgetStore)? = null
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

    internal suspend fun reschedulePending(context: Context, manualWake: Boolean = false) {
      val store = storeFactoryForTest?.invoke(context.applicationContext)
        ?: NanoflowWidgetStore(context.applicationContext)
      val binding = store.readBinding() ?: return
      store.retireInactiveReplayEvents(binding.deviceId, binding.bindingGeneration)
      val pending = store.currentFocusReplayEvents(binding)
      for (event in pending) {
        if (event.hasNetworkReplayTarget()) continue
        val claimed = store.takeoverDurableReplayEvents(binding.deviceId, binding.bindingGeneration, event.eventId)
          .singleOrNull()
          ?.let { store.claimDurableReplayEvent(it) } ?: continue
        store.updateDurableReplayEvent(claimed.eventId, "needs-review", "focus replay target or action is missing or local-only")
      }
      val operationIds = pending.filter { it.hasNetworkReplayTarget() }.map { it.operationId }.distinct()
      if (operationIds.isEmpty()) return
      schedulePending(context, binding.deviceId, binding.bindingGeneration, operationIds, manualWake)
    }

    private suspend fun NanoflowWidgetStore.pendingFocusReplay(
      binding: StoredWidgetBinding,
    ): List<NanoflowWidgetReplayEvent> = currentFocusReplayEvents(binding).filter { it.hasNetworkReplayTarget() }

    private suspend fun NanoflowWidgetStore.currentFocusReplayEvents(
      binding: StoredWidgetBinding,
    ): List<NanoflowWidgetReplayEvent> =
      readDurableReplayEvents().filter { event ->
        event.kind == "focus-action" &&
          event.status in ACTIVE_FOCUS_REPLAY_STATES &&
          event.ownerDeviceId == binding.deviceId &&
          event.bindingGeneration == binding.bindingGeneration
      }

    private fun NanoflowWidgetReplayEvent.hasNetworkReplayTarget(): Boolean =
      !appWidgetInstanceId.isNullOrBlank() && isNetworkReplayableFocusAction(focusAction, taskId, targetIndex)

    internal fun schedule(context: Context, ownerDeviceId: String, bindingGeneration: Int): Operation =
      enqueue(context, ownerDeviceId, bindingGeneration, ExistingWorkPolicy.KEEP)

    internal fun scheduleRecoveryWake(
      context: Context,
      ownerDeviceId: String,
      bindingGeneration: Int,
      operationId: String,
    ): Operation = enqueue(
      context, ownerDeviceId, bindingGeneration, ExistingWorkPolicy.KEEP, recoveryOperationId = operationId,
    )

    internal suspend fun schedulePending(
      context: Context,
      ownerDeviceId: String,
      bindingGeneration: Int,
      operationIds: List<String>,
      manualWake: Boolean = false,
      enqueuePrimary: suspend () -> Unit = {
        enqueue(context, ownerDeviceId, bindingGeneration, ExistingWorkPolicy.KEEP, manualWake).await()
      },
      enqueueRecovery: suspend (String) -> Unit = { operationId ->
        scheduleRecoveryWake(context, ownerDeviceId, bindingGeneration, operationId).await()
      },
    ): Unit = coroutineScope {
      // Arm the fast path even when a delayed wake is slow to persist. Still confirm both
      // paths because KEEP can coalesce the primary with a worker that already read the journal.
      val primaryFailure = async {
        try {
          enqueuePrimary()
          null
        } catch (error: CancellationException) {
          throw error
        } catch (error: Exception) {
          error
        }
      }
      var firstRecoveryFailure: Exception? = null
      // Each operation needs its own delayed wake while the preceding operation can still be settling.
      for (operationId in operationIds) {
        try {
          enqueueRecovery(operationId)
        } catch (error: CancellationException) {
          throw error
        } catch (error: Exception) {
          if (firstRecoveryFailure == null) firstRecoveryFailure = error
          NanoflowWidgetTelemetry.warn("widget_focus_recovery_wake_enqueue_failed", error = error)
        }
      }
      primaryFailure.await()?.let { throw it }
      firstRecoveryFailure?.let { throw it }
    }

    /** Appends one continuation to the current chain; KEEP would lose this wake while a worker is ending. */
    internal fun scheduleContinuation(context: Context, ownerDeviceId: String, bindingGeneration: Int): Operation =
      enqueue(context, ownerDeviceId, bindingGeneration, ExistingWorkPolicy.APPEND_OR_REPLACE)

    private fun enqueue(
      context: Context,
      ownerDeviceId: String,
      bindingGeneration: Int,
      policy: ExistingWorkPolicy,
      manualWake: Boolean = false,
      recoveryOperationId: String? = null,
    ): Operation {
      val recoveryWake = recoveryOperationId != null
      val request = OneTimeWorkRequestBuilder<NanoflowWidgetFocusReplayWorker>()
        .apply { if (recoveryWake) setInitialDelay(RECOVERY_WAKE_DELAY_SECONDS, TimeUnit.SECONDS) }
        .setInputData(
          workDataOf(
            OWNER_DEVICE_ID to ownerDeviceId,
            BINDING_GENERATION_KEY to bindingGeneration,
            MANUAL_WAKE_KEY to manualWake,
            RECOVERY_WAKE_KEY to recoveryWake,
            RECOVERY_OPERATION_ID_KEY to recoveryOperationId,
          ),
        )
        .setConstraints(Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build())
        .setBackoffCriteria(BackoffPolicy.LINEAR, 10, TimeUnit.SECONDS)
        .build()
      val baseName = uniqueWorkName(ownerDeviceId, bindingGeneration)
      val workName = when {
        recoveryOperationId != null -> "$baseName-recovery-$recoveryOperationId"
        manualWake -> "$baseName-manual"
        else -> baseName
      }
      return WorkManager.getInstance(context.applicationContext)
        .enqueueUniqueWork(workName, policy, request)
    }

    internal fun uniqueWorkName(ownerDeviceId: String, bindingGeneration: Int): String =
      "$UNIQUE_WORK_PREFIX$ownerDeviceId-$bindingGeneration"
  }
}

private val ACTIVE_FOCUS_REPLAY_STATES = setOf("pending", "processing", "failed")
