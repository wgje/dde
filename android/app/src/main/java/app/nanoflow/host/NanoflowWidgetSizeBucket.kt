package app.nanoflow.host

import android.appwidget.AppWidgetManager
import android.os.Build
import android.os.Bundle
import android.util.SizeF
import androidx.core.os.BundleCompat

internal fun resolveNanoflowWidgetSizeBucket(options: Bundle, fallback: String? = null): String {
  // MIN_WIDTH/MIN_HEIGHT describe the size currently allocated by the launcher after
  // placement and every resize callback. OPTION_APPWIDGET_SIZES enumerates all sizes
  // the user may choose; taking its minimum would pin every modern widget to the
  // smallest renderer even after the user enlarges it.
  val width = options.getInt(AppWidgetManager.OPTION_APPWIDGET_MIN_WIDTH)
  val height = options.getInt(AppWidgetManager.OPTION_APPWIDGET_MIN_HEIGHT)
  if (width > 0 && height > 0) {
    return classifyWidgetSize(width.toFloat(), height.toFloat()).bucket
  }

  if (fallback != null) return fallback

  // Only use the resizable-size catalogue when current bounds are unavailable. Its
  // minimum remains the safe shared-view fallback for initial previews.
  if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
    val sizes = BundleCompat.getParcelableArrayList(
      options, AppWidgetManager.OPTION_APPWIDGET_SIZES, SizeF::class.java,
    )
    sizes.orEmpty().asSequence()
      .filter { it.width > 0 && it.height > 0 }
      .map { classifyWidgetSize(it.width, it.height) }
      .minOrNull()?.let { return it.bucket }
  }

  return WidgetSizeTier.SMALL.bucket
}

private fun classifyWidgetSize(width: Float, height: Float): WidgetSizeTier = when {
  width < 220 || height < 120 -> WidgetSizeTier.SMALL
  height < 200 -> WidgetSizeTier.MEDIUM
  else -> WidgetSizeTier.LARGE
}
