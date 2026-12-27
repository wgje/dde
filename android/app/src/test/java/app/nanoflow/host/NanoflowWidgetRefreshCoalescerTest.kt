package app.nanoflow.host

import android.content.Context
import androidx.test.core.app.ApplicationProvider
import org.junit.After
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

@RunWith(RobolectricTestRunner::class)
class NanoflowWidgetRefreshCoalescerTest {
  private val context: Context = ApplicationProvider.getApplicationContext()

  @After
  fun clearState() {
    NanoflowWidgetRefreshCoalescer.takePending(context)
    NanoflowWidgetRefreshCoalescer.markCompleted(context, 0L)
  }

  @Test
  fun `repeated triggers collapse into one latest trailing reason`() {
    NanoflowWidgetRefreshCoalescer.markPending(context, "first")
    NanoflowWidgetRefreshCoalescer.markPending(context, "latest")
    assertEquals("latest", NanoflowWidgetRefreshCoalescer.takePending(context))
    assertNull(NanoflowWidgetRefreshCoalescer.takePending(context))
  }

  @Test
  fun `completed global refresh timestamp is durable`() {
    NanoflowWidgetRefreshCoalescer.markCompleted(context, 1234L)
    assertEquals(1234L, NanoflowWidgetRefreshCoalescer.lastCompletedAt(context))
  }

  @Test
  fun `TWA session bursts never publish a reusable global completion`() {
    assertFalse(
      NanoflowWidgetRefreshCoalescer.shouldRecordGlobalCompletion(
        reason = "twa-session-from-launcher-8s",
        globalRefresh = true,
      ),
    )
    assertFalse(
      NanoflowWidgetRefreshCoalescer.shouldRecordGlobalCompletion(
        reason = "twa-session-from-widget-90s",
        globalRefresh = true,
      ),
    )
    assertTrue(
      NanoflowWidgetRefreshCoalescer.shouldRecordGlobalCompletion(
        reason = "package-replaced",
        globalRefresh = true,
      ),
    )
    assertFalse(
      NanoflowWidgetRefreshCoalescer.shouldRecordGlobalCompletion(
        reason = "package-replaced",
        globalRefresh = false,
      ),
    )
  }
}
