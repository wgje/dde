package app.nanoflow.host

import android.content.Context
import androidx.work.Constraints
import androidx.work.CoroutineWorker
import androidx.work.Data
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.Operation
import androidx.work.WorkInfo
import androidx.work.WorkManager
import androidx.work.WorkerParameters
import androidx.work.await
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext

/** Coalesces widget push signals ahead of the expensive authoritative summary refresh. */
class NanoflowWidgetPushSignalWorker(context: Context, params: WorkerParameters) :
  CoroutineWorker(context, params) {
  override suspend fun doWork(): Result {
    val rawSession = inputData.getString(NanoflowWidgetTargetedRefresh.FOCUS_REFRESH_SESSION_KEY)
    if (rawSession != null && !isCanonicalWidgetFocusSession(rawSession)) return Result.success()
    val name = refreshName(rawSession)
    val manager = WorkManager.getInstance(applicationContext)
    return try {
      scheduling.withLock {
        // Once entered, finish the enqueue transaction before a replacement signal checks the queue.
        withContext(Dispatchers.IO + NonCancellable) {
          val work = manager.getWorkInfosForUniqueWorkFlow(name).first()
          val now = System.currentTimeMillis()
          val running = work.any { it.state == WorkInfo.State.RUNNING }
          val queued = work.filter { it.state == WorkInfo.State.ENQUEUED }
          val backedOff = queued.isNotEmpty() && queued.all { it.runAttemptCount > 0 && it.nextScheduleTimeMillis > now }
          val blocked = work.any { it.state == WorkInfo.State.BLOCKED }
          // A new push may arrive after reconnect. Let it wake the scope immediately if the
          // only runnable entry is an older retry still delayed by WorkManager backoff.
          val policy = when {
            !running && backedOff -> ExistingWorkPolicy.REPLACE
            queued.isNotEmpty() || blocked -> null
            running -> ExistingWorkPolicy.APPEND_OR_REPLACE
            else -> ExistingWorkPolicy.KEEP
          }
          if (policy != null) {
            val request = OneTimeWorkRequestBuilder<NanoflowWidgetRefreshWorker>()
              .setInputData(inputData)
              .setConstraints(Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build())
              .build()
            manager.enqueueUniqueWork(name, policy, request).await()
          }
        }
      }
      Result.success()
    } catch (cancelled: CancellationException) {
      throw cancelled
    } catch (error: Exception) {
      NanoflowSentry.captureUnexpected(error, "widget_push_refresh_schedule_failed")
      Result.retry()
    }
  }

  companion object {
    private val scheduling = Mutex()

    internal fun isGlobalPush(reason: String) = reason == "widget-dirty-push" || reason == "widget-push-messages-deleted"

    internal fun signalName(session: String?) = refreshName(session) + "-signal"
    internal fun refreshName(session: String?) = if (session == null) {
      "nanoflow-widget-refresh-push"
    } else {
      "nanoflow-widget-refresh-focus-push-$session"
    }

    internal fun enqueue(context: Context, reason: String, session: String? = null): Operation? {
      if (session != null && !isCanonicalWidgetFocusSession(session)) return null
      val input = Data.Builder().putString("reason", reason)
      if (session != null) input.putString(NanoflowWidgetTargetedRefresh.FOCUS_REFRESH_SESSION_KEY, session)
      val request = OneTimeWorkRequestBuilder<NanoflowWidgetPushSignalWorker>()
        .setInputData(input.build())
        .build()
      return WorkManager.getInstance(context).enqueueUniqueWork(signalName(session), ExistingWorkPolicy.REPLACE, request)
    }
  }
}
