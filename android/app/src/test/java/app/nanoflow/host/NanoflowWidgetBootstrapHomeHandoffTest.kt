package app.nanoflow.host

import android.os.Looper
import androidx.lifecycle.MutableLiveData
import androidx.work.WorkInfo
import java.time.Duration
import java.util.UUID
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class NanoflowWidgetBootstrapHomeHandoffTest {
  @Test
  fun `returns once when targeted work finishes before the deadline`() {
    val id = UUID.randomUUID()
    val work = MutableLiveData(WorkInfo(id, WorkInfo.State.ENQUEUED, emptySet()))
    val handoff = NanoflowWidgetBootstrapHomeHandoff()
    var returns = 0

    handoff.await(work) { returns += 1 }
    work.value = WorkInfo(id, WorkInfo.State.RUNNING, emptySet())
    assertEquals(0, returns)

    work.value = WorkInfo(id, WorkInfo.State.SUCCEEDED, emptySet())
    assertEquals(1, returns)
    assertFalse(work.hasObservers())
    shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(8))
    assertEquals(1, returns)
  }

  @Test
  fun `returns on timeout and detaches the observer without completing the work`() {
    val id = UUID.randomUUID()
    val work = MutableLiveData(WorkInfo(id, WorkInfo.State.ENQUEUED, emptySet()))
    val handoff = NanoflowWidgetBootstrapHomeHandoff()
    var returns = 0

    handoff.await(work) { returns += 1 }
    shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(7))
    assertEquals(0, returns)
    shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(1))
    assertEquals(1, returns)
    assertFalse(work.hasObservers())
    assertEquals(WorkInfo.State.ENQUEUED, work.value?.state)
  }

  @Test
  fun `replaced or abandoned callback cannot take the user home`() {
    val old = MutableLiveData(WorkInfo(UUID.randomUUID(), WorkInfo.State.RUNNING, emptySet()))
    val latest = MutableLiveData<WorkInfo>()
    val handoff = NanoflowWidgetBootstrapHomeHandoff()
    var returns = 0

    handoff.await(old) { returns += 1 }
    handoff.await(latest) { returns += 1 }
    assertFalse(old.hasObservers())
    assertTrue(handoff.cancel())
    assertFalse(latest.hasObservers())
    shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(8))
    assertEquals(0, returns)
  }
}
