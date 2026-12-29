package app.nanoflow.host

import android.content.Context
import androidx.work.BackoffPolicy
import androidx.work.Constraints
import androidx.work.CoroutineWorker
import androidx.work.Data
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.WorkerParameters
import androidx.work.await
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.withTimeoutOrNull
import java.util.concurrent.TimeUnit

/** Retries offline replay scheduling without refreshing the widget summary. */
class NanoflowWidgetReplayWakeWorker(context: Context, params: WorkerParameters) : CoroutineWorker(context, params) {
  override suspend fun doWork(): Result {
    val appWidgetId = inputData.getInt(NanoflowWidgetTargetedRefresh.TARGET_APP_WIDGET_ID_KEY, 0).takeIf { it > 0 }
    val installed = if (appWidgetId == null) {
      NanoflowWidgetReceiver.hasInstalledWidgets(applicationContext)
    } else {
      NanoflowWidgetReceiver.hasInstalledWidgets(applicationContext, appWidgetId)
    }
    if (!installed) return Result.success()
    val armed = NanoflowWidgetTargetedRefresh.wakeReplay(
      applicationContext, NanoflowWidgetRepository(applicationContext), REPLAY_WAKE_RETRY_REASON, appWidgetId,
    )
    return if (armed) Result.success() else Result.retry()
  }

  companion object {
    private const val REPLAY_WAKE_RETRY_REASON = "widget-replay-wake-retry"
    private const val REPLAY_WAKE_ENQUEUE_TIMEOUT_MS = 2_000L
    internal fun uniqueWorkName(appWidgetId: Int?): String = "nanoflow-widget-replay-wake-${appWidgetId ?: "all"}"

    internal suspend fun enqueue(context: Context, appWidgetId: Int?): Boolean = try {
      withTimeoutOrNull(REPLAY_WAKE_ENQUEUE_TIMEOUT_MS) {
        val data = Data.Builder().putString("reason", REPLAY_WAKE_RETRY_REASON)
        appWidgetId?.let { data.putInt(NanoflowWidgetTargetedRefresh.TARGET_APP_WIDGET_ID_KEY, it) }
        val work = OneTimeWorkRequestBuilder<NanoflowWidgetReplayWakeWorker>()
          .setInputData(data.build())
          .setConstraints(Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build())
          .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 10, TimeUnit.SECONDS)
          .build()
        WorkManager.getInstance(context)
          // Each wake reads current durable actions. Replace any earlier scan or backoff.
          .enqueueUniqueWork(uniqueWorkName(appWidgetId), ExistingWorkPolicy.REPLACE, work).await()
        true
      } == true
    } catch (error: CancellationException) {
      throw error
    } catch (error: Exception) {
      NanoflowWidgetTelemetry.warn("widget_replay_wake_retry_enqueue_failed", error = error)
      false
    }
  }
}
