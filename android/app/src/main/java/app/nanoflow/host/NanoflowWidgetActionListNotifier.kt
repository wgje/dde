package app.nanoflow.host

import android.appwidget.AppWidgetManager
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull

internal object NanoflowWidgetActionListNotifier {
  private val viewIds = intArrayOf(
    R.id.nano_widget_tab_list,
    R.id.nano_widget_content_list,
    R.id.nano_widget_gate_actions_list,
    R.id.nano_widget_focus_actions_list,
    R.id.nano_widget_focus_wait_presets_list,
    R.id.nano_widget_refresh_list,
  )

  fun notify(appWidgetManager: AppWidgetManager, appWidgetIds: IntArray) {
    val ids = appWidgetIds.distinct().toIntArray()
    if (ids.isEmpty()) return
    for (viewId in viewIds) {
      runCatching { appWidgetManager.notifyAppWidgetViewDataChanged(ids, viewId) }
        .onFailure { error ->
          NanoflowWidgetTelemetry.warn(
            "widget_action_lists_notify_failed",
            mapOf("viewId" to viewId, "widgetCount" to ids.size),
            error,
          )
        }
    }
  }
}

/**
 * Serializes list notifications on a background dispatcher. The first applied widget is notified
 * immediately; widgets applied while that launcher IPC is in flight are drained as one follow-up
 * batch. Publication callers only enqueue and never wait on launcher IPC.
 */
internal class NanoflowWidgetActionListNotificationQueue(
  private val notifyBatch: (IntArray) -> Unit,
  dispatcher: CoroutineDispatcher = Dispatchers.IO,
) {
  private val channel = Channel<Int>(Channel.UNLIMITED)
  private val scope = CoroutineScope(SupervisorJob() + dispatcher)
  private val job = scope.launch {
    val batch = linkedSetOf<Int>()
    while (true) {
      val first = channel.receiveCatching().getOrNull() ?: break
      batch += first
      while (true) {
        val next = channel.tryReceive().getOrNull() ?: break
        batch += next
      }
      val ids = batch.toIntArray()
      batch.clear()
      try {
        notifyBatch(ids)
      } catch (error: Throwable) {
        NanoflowWidgetTelemetry.warn(
          "widget_action_list_batch_failed",
          mapOf("widgetCount" to ids.size),
          error,
        )
      }
    }
  }

  fun enqueue(appWidgetId: Int) {
    channel.trySend(appWidgetId)
  }

  suspend fun close() {
    channel.close()
    val completed = withTimeoutOrNull(15_000) { job.join() }
    if (completed == null) job.cancel()
    scope.cancel()
  }
}