package app.nanoflow.host

import android.content.Context
import java.time.Duration
import java.time.Instant
import kotlinx.coroutines.CancellationException

internal suspend fun buildWidgetCompactSyncBadge(
  context: Context,
  summary: WidgetSummaryResponse,
  readCachedAtMillis: suspend () -> Long?,
): String? {
  // A retry can persist cache-only data and advance its local write timestamp.
  // Only a cloud-confirmed view should turn that timestamp into a sync age.
  nonConfirmedWidgetSyncBadge(context, summary)?.let { return it }
  if (summary.sourceState != "cloud-confirmed") return null
  val localFetchedAtMs = try {
    readCachedAtMillis()
  } catch (cancelled: CancellationException) {
    throw cancelled
  } catch (_: Exception) {
    null
  }
  val instant = localFetchedAtMs?.takeIf { it > 0L }?.let(Instant::ofEpochMilli)
    ?: summary.cloudUpdatedAt?.let { runCatching { Instant.parse(it) }.getOrNull() }
    ?: return null
  val minutes = Duration.between(instant, Instant.now()).toMinutes().coerceAtLeast(0)
  return when {
    minutes <= 1 -> "刚刚"
    minutes < 60 -> "${minutes} 分前"
    minutes < 1440 -> "${minutes / 60} 小时前"
    else -> "较旧"
  }
}

internal fun buildWidgetStatusBadge(context: Context, summary: WidgetSummaryResponse): String =
  nonConfirmedWidgetSyncBadge(context, summary) ?: when (summary.freshnessState) {
    "stale", "aging" -> context.getString(R.string.nanoflow_widget_badge_stale)
    else -> context.getString(R.string.nanoflow_widget_badge_ready)
  }

private fun nonConfirmedWidgetSyncBadge(context: Context, summary: WidgetSummaryResponse): String? = when {
  summary.code == "WIDGET_REFRESH_DISABLED" -> context.getString(R.string.nanoflow_widget_badge_paused)
  summary.sourceState == "cache-only" -> context.getString(R.string.nanoflow_widget_badge_cached)
  summary.sourceState == "cloud-pending-local-hint" || summary.sourceState == "cloud-pending-local-focus-mutation" ->
    context.getString(R.string.nanoflow_widget_badge_syncing)
  else -> null
}
