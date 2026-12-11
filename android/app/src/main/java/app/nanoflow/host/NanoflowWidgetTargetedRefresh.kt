package app.nanoflow.host

import android.appwidget.AppWidgetManager
import android.content.ComponentName
import android.content.Context
import androidx.work.Data
import androidx.work.ExistingWorkPolicy
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.WorkManager
import java.util.UUID
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.emptyFlow
import kotlinx.coroutines.flow.flow

/**
 * Refresh path for the exact widget named by an accepted bootstrap callback.
 *
 * The callback names its host widget, so the newly bound card can render without
 * waiting for the global refresh to walk every sibling instance in series.
 */
internal object NanoflowWidgetTargetedRefresh {
  internal const val TARGET_APP_WIDGET_ID_KEY = "targetAppWidgetId"
  private const val WORK_PREFIX = "nanoflow-widget-refresh-target"

  /** One-shot work under a per-widget unique name, independent of the global refresh chain. */
  fun enqueue(context: Context, appWidgetId: Int, reason: String): UUID {
    NanoflowWidgetTelemetry.info(
      "widget_refresh_targeted_enqueued",
      mapOf("reason" to reason, "appWidgetId" to appWidgetId),
    )
    val request = OneTimeWorkRequestBuilder<NanoflowWidgetRefreshWorker>()
      .setInputData(
        Data.Builder()
          .putString("reason", reason)
          .putInt(TARGET_APP_WIDGET_ID_KEY, appWidgetId)
          .build(),
      )
      .build()
    WorkManager.getInstance(context).enqueueUniqueWork(
      "$WORK_PREFIX-$appWidgetId",
      ExistingWorkPolicy.REPLACE,
      request,
    )
    return request.id
  }

  /**
   * Targeted flow for one callback-named widget; the global flow otherwise.
   * A stale or invalid id resolves to an empty flow so the worker settles instead of retrying.
   */
  fun refreshFlow(
    inputData: Data,
    context: Context,
    appWidgetManager: AppWidgetManager,
    repository: NanoflowWidgetRepository,
    reason: String,
  ): Flow<NanoflowWidgetAuthoritativeRefreshTicket> {
    if (!inputData.keyValueMap.containsKey(TARGET_APP_WIDGET_ID_KEY)) {
      return flow {
        if (reason == "periodic-refresh") NanoflowWidgetGateReplayWorker.reschedulePending(context)
        repository.refreshInstalledWidgets().collect { emit(it) }
      }
    }
    val requested = inputData.getInt(TARGET_APP_WIDGET_ID_KEY, AppWidgetManager.INVALID_APPWIDGET_ID)
    val installed = appWidgetManager.getAppWidgetIds(
      ComponentName(context, NanoflowWidgetReceiver::class.java),
    )
    if (resolveTargetAppWidgetId(requested, installed) == null) {
      NanoflowWidgetTelemetry.warn(
        "widget_refresh_target_skipped",
        mapOf("reason" to reason, "appWidgetId" to requested),
      )
      return emptyFlow()
    }
    return flow { repository.refreshWidget(requested)?.let { emit(it) } }
  }

  /** Returns [requested] only while that exact id is still an installed host widget. */
  internal fun resolveTargetAppWidgetId(requested: Int, installed: IntArray): Int? =
    requested.takeIf { it != AppWidgetManager.INVALID_APPWIDGET_ID && installed.contains(it) }
}