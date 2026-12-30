package app.nanoflow.host

import android.appwidget.AppWidgetManager
import android.os.Bundle
import android.util.SizeF
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import kotlin.test.Test
import kotlin.test.assertEquals

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class NanoflowWidgetSizeBucketTest {
  @Test fun `legacy dimensions need enough room on both axes`() {
    assertEquals("2x2", resolveNanoflowWidgetSizeBucket(legacyOptions(180, 260)))
    assertEquals("2x2", resolveNanoflowWidgetSizeBucket(legacyOptions(300, 90)))
    assertEquals("4x2", resolveNanoflowWidgetSizeBucket(legacyOptions(220, 120)))
    assertEquals("4x2", resolveNanoflowWidgetSizeBucket(legacyOptions(220, 200)))
    assertEquals("4x2", resolveNanoflowWidgetSizeBucket(legacyOptions(279, 250)))
    assertEquals("4x3", resolveNanoflowWidgetSizeBucket(legacyOptions(280, 200)))
  }

  @Test fun `current dimensions win over the resizable options on android 12`() {
    val options = legacyOptions(360, 300)
    options.putParcelableArrayList(
      AppWidgetManager.OPTION_APPWIDGET_SIZES, arrayListOf(SizeF(190f, 300f), SizeF(360f, 125f)),
    )
    assertEquals("4x3", resolveNanoflowWidgetSizeBucket(options, fallback = "2x2"))

    options.putParcelableArrayList(
      AppWidgetManager.OPTION_APPWIDGET_SIZES, arrayListOf(SizeF(250f, 124f), SizeF(320f, 260f)),
    )
    assertEquals("4x3", resolveNanoflowWidgetSizeBucket(options))
  }

  @Test fun `resizable options remain a conservative fallback when current bounds are absent`() {
    val options = Bundle().apply {
      putParcelableArrayList(
        AppWidgetManager.OPTION_APPWIDGET_SIZES,
        arrayListOf(SizeF(190f, 300f), SizeF(360f, 125f)),
      )
    }
    assertEquals("2x2", resolveNanoflowWidgetSizeBucket(options))
  }

  @Test fun `incomplete launcher bounds preserve the last size`() {
    val options = legacyOptions(320, 0)
    options.putParcelableArrayList(AppWidgetManager.OPTION_APPWIDGET_SIZES, arrayListOf(SizeF(300f, 0f)))
    assertEquals("4x2", resolveNanoflowWidgetSizeBucket(options, fallback = "4x2"))
    assertEquals("2x2", resolveNanoflowWidgetSizeBucket(options))
  }

  @Test fun `reported sizes replace the stored bucket when legacy bounds are incomplete`() {
    val options = legacyOptions(0, 300).apply {
      putParcelableArrayList(
        AppWidgetManager.OPTION_APPWIDGET_SIZES,
        arrayListOf(SizeF(300f, 240f), SizeF(320f, 270f)),
      )
    }
    assertEquals("4x3", resolveNanoflowWidgetSizeBucket(options, fallback = "2x2"))
  }

  private fun legacyOptions(width: Int, height: Int) = Bundle().apply {
    putInt(AppWidgetManager.OPTION_APPWIDGET_MIN_WIDTH, width)
    putInt(AppWidgetManager.OPTION_APPWIDGET_MIN_HEIGHT, height)
  }
}
