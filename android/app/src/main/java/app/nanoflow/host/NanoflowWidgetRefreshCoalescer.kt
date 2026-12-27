package app.nanoflow.host

import android.content.Context

internal object NanoflowWidgetRefreshCoalescer {
  private const val PREFERENCES_NAME = "nanoflow_widget_refresh_coalescer"
  private const val KEY_PENDING_REASON = "pending_reason"
  private const val KEY_LAST_GLOBAL_COMPLETED_AT = "last_global_completed_at"

  @Synchronized
  fun markPending(context: Context, reason: String) {
    preferences(context).edit()
      .putString(KEY_PENDING_REASON, reason.take(160))
      .apply()
  }

  @Synchronized
  fun takePending(context: Context): String? {
    val preferences = preferences(context)
    val reason = preferences.getString(KEY_PENDING_REASON, null)?.takeIf { it.isNotBlank() }
    if (reason != null) preferences.edit().remove(KEY_PENDING_REASON).commit()
    return reason
  }

  internal fun shouldRecordGlobalCompletion(reason: String, globalRefresh: Boolean): Boolean =
    globalRefresh && !NanoflowWidgetTwaSessionRefresh.isBurstReason(reason)

  @Synchronized
  fun markCompleted(context: Context, completedAtMs: Long = System.currentTimeMillis()) {
    preferences(context).edit().putLong(KEY_LAST_GLOBAL_COMPLETED_AT, completedAtMs).apply()
  }

  @Synchronized
  fun lastCompletedAt(context: Context): Long =
    preferences(context).getLong(KEY_LAST_GLOBAL_COMPLETED_AT, 0L)

  private fun preferences(context: Context) = context.applicationContext.getSharedPreferences(
    PREFERENCES_NAME,
    Context.MODE_PRIVATE,
  )
}
