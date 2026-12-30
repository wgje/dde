package app.nanoflow.host

import android.appwidget.AppWidgetManager
import android.os.Build
import android.os.Bundle
import android.util.SizeF
import androidx.core.os.BundleCompat

internal fun resolveNanoflowWidgetSizeBucket(options: Bundle, fallback: String? = null): String {
  // Prefer the legacy bounds when the launcher provides both dimensions.
  val width = options.getInt(AppWidgetManager.OPTION_APPWIDGET_MIN_WIDTH)
  val height = options.getInt(AppWidgetManager.OPTION_APPWIDGET_MIN_HEIGHT)
  if (width > 0 && height > 0) {
    return classifyWidgetSize(width.toFloat(), height.toFloat()).bucket
  }

  // Android 12+ launchers can report the current supported sizes without legacy
  // bounds. One shared RemoteViews layout must fit all reported sizes.
  if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
    val sizes = BundleCompat.getParcelableArrayList(
      options, AppWidgetManager.OPTION_APPWIDGET_SIZES, SizeF::class.java,
    )
    sizes.orEmpty().asSequence()
      .filter { it.width.isFinite() && it.height.isFinite() && it.width > 0 && it.height > 0 }
      .map { classifyWidgetSize(it.width, it.height) }
      .minOrNull()?.let { return it.bucket }
  }

  return fallback ?: WidgetSizeTier.SMALL.bucket
}

private fun classifyWidgetSize(width: Float, height: Float): WidgetSizeTier = when {
  width < 220 || height < 120 -> WidgetSizeTier.SMALL
  // The expanded wait row alone occupies 266dp with fixed horizontal chrome.
  // Keep the flexible 4x2 layout on narrow hosts, even if they are tall.
  width < 280 || height < 200 -> WidgetSizeTier.MEDIUM
  else -> WidgetSizeTier.LARGE
}
