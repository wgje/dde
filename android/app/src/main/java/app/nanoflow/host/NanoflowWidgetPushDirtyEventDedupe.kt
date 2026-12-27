package app.nanoflow.host

import android.content.Context
import org.json.JSONArray

internal class NanoflowWidgetPushDirtyEventDedupe(context: Context) {
  private val preferences = context.applicationContext.getSharedPreferences(
    PREFERENCES_NAME,
    Context.MODE_PRIVATE,
  )

  @Synchronized
  fun shouldProcess(eventId: String): Boolean {
    val normalized = eventId.trim()
    if (normalized.isEmpty() || normalized.length > MAX_EVENT_ID_LENGTH) return true
    val current = readEventIds()
    if (normalized in current) {
      NanoflowWidgetTelemetry.info("widget_push_dirty_deduplicated")
      return false
    }
    val next = (current + normalized).takeLast(MAX_RETAINED_EVENTS)
    preferences.edit().putString(KEY_EVENT_IDS, JSONArray(next).toString()).commit()
    return true
  }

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
    const val PREFERENCES_NAME = "nanoflow_widget_push_dirty_dedupe"
    const val KEY_EVENT_IDS = "recent_event_ids"
    const val MAX_RETAINED_EVENTS = 64
    const val MAX_EVENT_ID_LENGTH = 256
  }
}
