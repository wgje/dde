package app.nanoflow.host

import android.content.Context
import androidx.work.Operation
import com.google.common.util.concurrent.ListenableFuture
import org.json.JSONArray
import java.util.concurrent.Executor

internal fun reportWidgetDirtyRefreshEnqueueFailure(error: Throwable) {
  NanoflowWidgetTelemetry.warn(
    "widget_push_refresh_enqueue_failed",
    mapOf("errorType" to error.javaClass.simpleName),
    error,
  )
}

internal class NanoflowWidgetPushDirtyEventDedupe(context: Context) {
  private val preferences = context.applicationContext.getSharedPreferences(
    PREFERENCES_NAME,
    Context.MODE_PRIVATE,
  )

  fun shouldProcess(eventId: String): Boolean {
    val normalized = normalizedEventId(eventId) ?: return true
    if (synchronized(lock) { normalized in readEventIds() }) {
      NanoflowWidgetTelemetry.info("widget_push_dirty_deduplicated")
      return false
    }
    return true
  }

  fun recordOnEnqueueSuccess(
    eventId: String,
    result: ListenableFuture<Operation.State.SUCCESS>,
    reportFailure: (Throwable) -> Unit = ::reportWidgetDirtyRefreshEnqueueFailure,
  ) {
    result.addListener({
      nanoflowWidgetAttemptSafely({
        result.get()
        val normalized = normalizedEventId(eventId)
        if (normalized != null) synchronized(lock) {
          val current = readEventIds()
          if (normalized !in current) {
            val next = (current + normalized).takeLast(MAX_RETAINED_EVENTS)
            preferences.edit().putString(KEY_EVENT_IDS, JSONArray(next).toString()).apply()
          }
        }
      }, reportFailure)
    }, directExecutor)
  }

  private fun normalizedEventId(eventId: String): String? =
    eventId.trim().takeIf { it.isNotEmpty() && it.length <= MAX_EVENT_ID_LENGTH }

  private fun readEventIds(): List<String> {
    val raw = preferences.getString(KEY_EVENT_IDS, null) ?: return emptyList()
    return runCatching {
      val array = JSONArray(raw)
      buildList {
        for (index in 0 until array.length()) {
          val value = array.optString(index, "").trim()
          if (value.isNotEmpty() && value.length <= MAX_EVENT_ID_LENGTH) add(value)
        }
      }
    }.getOrDefault(emptyList())
  }

  private companion object {
    val lock = Any()
    val directExecutor = Executor { it.run() }
    const val PREFERENCES_NAME = "nanoflow_widget_push_dirty_dedupe"
    const val KEY_EVENT_IDS = "recent_event_ids"
    const val MAX_RETAINED_EVENTS = 64
    const val MAX_EVENT_ID_LENGTH = 256
  }
}
