package app.nanoflow.host

import android.content.Context
import androidx.test.core.app.ApplicationProvider
import androidx.work.Operation
import com.google.common.util.concurrent.SettableFuture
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
    completeEnqueue(dedupe, "webhook-1")
    assertFalse(dedupe.shouldProcess(" webhook-1 "))
    assertTrue(dedupe.shouldProcess("webhook-2"))
  }

  @Test
  fun `recent event retention is bounded`() {
    val dedupe = NanoflowWidgetPushDirtyEventDedupe(context)
    for (index in 0 until 70) completeEnqueue(dedupe, "webhook-$index")
    assertFalse(dedupe.shouldProcess("webhook-69"))
    assertTrue(dedupe.shouldProcess("webhook-0"))
  }

  @Test
  fun `a failed WorkManager enqueue leaves the same webhook eligible for delivery`() {
    val dedupe = NanoflowWidgetPushDirtyEventDedupe(context)
    val event = "webhook-1"
    val original = SettableFuture.create<Operation.State.SUCCESS>()
    var failed = false
    dedupe.recordOnEnqueueSuccess(event, original) { failed = true }
    assertTrue(dedupe.shouldProcess(event))
    original.setException(IllegalStateException("enqueue failed"))
    assertTrue(failed)
    assertTrue(dedupe.shouldProcess(event))

    completeEnqueue(NanoflowWidgetPushDirtyEventDedupe(context), event)
    assertFalse(dedupe.shouldProcess(event))
  }

  private fun completeEnqueue(dedupe: NanoflowWidgetPushDirtyEventDedupe, eventId: String) {
    val result = SettableFuture.create<Operation.State.SUCCESS>()
    dedupe.recordOnEnqueueSuccess(eventId, result) { throw AssertionError(it) }
    result.set(Operation.SUCCESS)
  }
}
