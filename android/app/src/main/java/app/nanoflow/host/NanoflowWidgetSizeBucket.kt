package app.nanoflow.host

import android.appwidget.AppWidgetManager
import android.os.Build
import android.os.Bundle
import android.util.SizeF
import androidx.core.os.BundleCompat

internal fun resolveNanoflowWidgetSizeBucket(options: Bundle, fallback: String? = null): String {
  // The current renderer publishes one RemoteViews tree. Select a tier that fits every
  // size the launcher can select, using the width and height from the same size entry.
  if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
    val sizes = BundleCompat.getParcelableArrayList(
      options, AppWidgetManager.OPTION_APPWIDGET_SIZES, SizeF::class.java,
    )
    sizes.orEmpty().asSequence()
      .filter { it.width > 0 && it.height > 0 }
      .map { classifyWidgetSize(it.width, it.height) }
      .minOrNull()?.let { return it.bucket }
  }

  val width = options.getInt(AppWidgetManager.OPTION_APPWIDGET_MIN_WIDTH)
  val height = options.getInt(AppWidgetManager.OPTION_APPWIDGET_MIN_HEIGHT)
  if (width <= 0 || height <= 0) return fallback ?: WidgetSizeTier.SMALL.bucket
  return classifyWidgetSize(width.toFloat(), height.toFloat()).bucket
}

private fun classifyWidgetSize(width: Float, height: Float): WidgetSizeTier = when {
  width < 220 || height < 120 -> WidgetSizeTier.SMALL
  height < 200 -> WidgetSizeTier.MEDIUM
  else -> WidgetSizeTier.LARGE
}
