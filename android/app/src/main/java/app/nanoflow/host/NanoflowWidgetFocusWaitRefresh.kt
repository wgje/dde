package app.nanoflow.host

import android.appwidget.AppWidgetManager
import android.content.Context
import androidx.work.Data
import androidx.work.ExistingWorkPolicy
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.WorkManager
import java.time.Instant
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.CancellationException

/** Schedules one read-only refresh per published Focus session and cloud wait deadline. */
internal object NanoflowWidgetFocusWaitRefresh {
  const val DEADLINE_MS_KEY = "focusWaitDeadlineMs"

  data class Deadline(val sessionId: String, val atMs: Long)

  suspend fun renderDue(
    context: Context,
    repository: NanoflowWidgetRepository,
    store: NanoflowWidgetStore,
    attempt: NanoflowWidgetAuthoritativeRefreshStart,
    deadline: Deadline,
  ) {
    val summary = attempt.summary ?: return
    val ticket = attempt.ticket
    val nowMs = System.currentTimeMillis()
    if (deadline.atMs > nowMs || summary.focus.focusSessionId != deadline.sessionId ||
      !hasDeadline(summary, deadline.atMs) || !ticket.isCurrent()
    ) return

    // Advance the local clock even when the network request that follows cannot refresh the summary.
    scheduleNext(context, ticket.appWidgetId, deadline.sessionId, summary, nowMs)
    val manager = AppWidgetManager.getInstance(context)
    try {
      val applied = NanoflowWidgetReceiver.renderAndApplyWidget(
        context, manager, repository, ticket.appWidgetId,
        partialUpdate = true,
        store = store,
        authoritativeTicket = ticket,
        afterApply = { NanoflowWidgetReceiver.notifyActionListsDataChanged(manager, ticket.appWidgetId) },
      )
      if (applied) NanoflowWidgetTelemetry.info(
        "widget_focus_wait_deadline_rendered_locally",
        mapOf("appWidgetId" to ticket.appWidgetId),
      )
    } catch (cancelled: CancellationException) {
      throw cancelled
    } catch (error: Exception) {
      NanoflowWidgetTelemetry.warn(
        "widget_focus_wait_deadline_local_render_failed",
        mapOf("appWidgetId" to ticket.appWidgetId),
        error,
      )
    }
  }

  fun schedule(context: Context, appWidgetId: Int, summary: WidgetSummaryResponse, nowMs: Long = System.currentTimeMillis()) {
    if (summary.sourceState != "cloud-confirmed" || summary.code != null) return
    val sessionId = summary.focus.focusSessionId?.takeIf(::isCanonicalWidgetFocusSession) ?: return
    scheduleNext(context, appWidgetId, sessionId, summary, nowMs)
  }

  private fun scheduleNext(context: Context, appWidgetId: Int, sessionId: String, summary: WidgetSummaryResponse, nowMs: Long) {
    val deadlineMs = deadlines(summary).filter { it > nowMs }.minOrNull() ?: return
    val request = OneTimeWorkRequestBuilder<NanoflowWidgetRefreshWorker>()
      .setInitialDelay(deadlineMs - nowMs, TimeUnit.MILLISECONDS)
      .setInputData(Data.Builder()
        .putString("reason", "focus-wait-deadline")
        .putString(NanoflowWidgetTargetedRefresh.FOCUS_REFRESH_SESSION_KEY, sessionId)
        .putInt(NanoflowWidgetTargetedRefresh.FOCUS_REFRESH_ORIGIN_KEY, appWidgetId)
        .putLong(DEADLINE_MS_KEY, deadlineMs)
        .build())
      .build()
    try {
      WorkManager.getInstance(context).enqueueUniqueWork(workName(sessionId, deadlineMs), ExistingWorkPolicy.KEEP, request)
    } catch (error: IllegalStateException) {
      NanoflowWidgetTelemetry.warn("widget_focus_wait_deadline_enqueue_failed", mapOf("appWidgetId" to appWidgetId), error)
    }
  }

  fun workName(sessionId: String, deadlineMs: Long): String = "nanoflow-widget-focus-wait-$sessionId-$deadlineMs"

  private val retainedCacheCodes = setOf(
    null, "WIDGET_SUMMARY_FOCUS_SESSION_MISMATCH", "RATE_LIMITED", "WIDGET_TEMPORARILY_UNAVAILABLE",
    "WIDGET_SUMMARY_INVALID", "WIDGET_REFRESH_DISABLED",
  )

  fun hasDeadline(summary: WidgetSummaryResponse, deadlineMs: Long): Boolean {
    val retainsCloudState = summary.sourceState == "cloud-confirmed" &&
      (summary.code == null || summary.code == "WIDGET_REFRESH_DISABLED")
    val retainsCacheState = summary.sourceState == "cache-only" && summary.code in retainedCacheCodes
    val canRender = summary.trustState != "auth-required" && summary.trustState != "untrusted"
    return canRender && (retainsCloudState || retainsCacheState) && deadlines(summary).any { it == deadlineMs }
  }

  private fun deadlines(summary: WidgetSummaryResponse): Sequence<Long> {
    if (!summary.focus.active || !summary.focus.valid) return emptySequence()
    val slots = summary.commandCenter.slots.asSequence()
      .filter { it.valid && !it.taskId.isNullOrBlank() && !it.waitExpired }
      .mapNotNull { it.waitEndAt }
    val dock = summary.dock.items.asSequence()
      .filter { it.valid && !it.taskId.isNullOrBlank() && !it.waitExpired }
      .mapNotNull { it.waitEndAt }
    return (slots + dock).mapNotNull { endAt -> runCatching { Instant.parse(endAt).toEpochMilli() }.getOrNull() }
  }
}
