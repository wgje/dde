package app.nanoflow.host

import android.content.Context
import androidx.test.core.app.ApplicationProvider
import org.junit.After
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import kotlin.test.assertFalse
import kotlin.test.assertTrue

@RunWith(RobolectricTestRunner::class)
class NanoflowWidgetPushDirtyEventDedupeTest {
  private val context: Context = ApplicationProvider.getApplicationContext()

  @After
  fun clearState() {
    context.getSharedPreferences("nanoflow_widget_push_dirty_dedupe", Context.MODE_PRIVATE)
      .edit().clear().commit()
  }

  @Test
  fun `duplicate webhook ids are suppressed while new and missing ids pass`() {
    val dedupe = NanoflowWidgetPushDirtyEventDedupe(context)
    assertTrue(dedupe.shouldProcess(""))
    assertTrue(dedupe.shouldProcess("webhook-1"))
    assertFalse(dedupe.shouldProcess(" webhook-1 "))
    assertTrue(dedupe.shouldProcess("webhook-2"))
  }

  @Test
  fun `recent event retention is bounded`() {
    val dedupe = NanoflowWidgetPushDirtyEventDedupe(context)
    for (index in 0 until 70) assertTrue(dedupe.shouldProcess("webhook-$index"))
    assertFalse(dedupe.shouldProcess("webhook-69"))
    assertTrue(dedupe.shouldProcess("webhook-0"))
  }
}
