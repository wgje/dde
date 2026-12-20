package app.nanoflow.host

import android.content.Context
import androidx.datastore.preferences.core.edit
import androidx.test.core.app.ApplicationProvider
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import kotlinx.coroutines.Deferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeout
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertTrue

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class NanoflowWidgetReplayStoreSnapshotTest {
  private val context: Context = ApplicationProvider.getApplicationContext()

  @Test
  fun `snapshot fence blocks a cross-instance live mutator until the live consumer releases`() = runBlocking {
    context.widgetDataStore.edit { it.clear() }
    val archive = NanoflowWidgetReplayArchiveStore(context)
    archive.clearForTest()
    val reader = NanoflowWidgetReplayStore(context)
    val writer = NanoflowWidgetReplayStore(context)
    val sequence = AtomicInteger(0)
    fun event(operationId: String, status: String) = NanoflowWidgetReplayEvent(
      eventId = "event-$operationId",
      operationId = operationId,
      kind = "focus-action",
      appWidgetId = 77,
      focusAction = NanoflowWidgetActionFactory.FOCUS_ACTION_COMPLETE,
      taskId = "task-$operationId",
      ownerDeviceId = "snapshot-owner",
      bindingGeneration = 2,
      status = status,
      createdAtMs = sequence.incrementAndGet().toLong(),
      updatedAtMs = sequence.incrementAndGet().toLong(),
    )

    val pending = event("live", status = "pending")
    val enteredLive = CountDownLatch(1)
    val releaseLive = CountDownLatch(1)
    val writerEntered = CountDownLatch(1)
    val writerDone = CountDownLatch(1)
    var readerJob: Deferred<NanoflowWidgetReplayArchiveSummary>? = null
    var writerJob: Deferred<NanoflowWidgetReplayEvent?>? = null
    try {
      archive.appendAll(listOf(event("seed", status = "needs-review")))
      // Pending persist touches only the live journal, never the archive file ledger.
      writer.persist(pending)

      val liveSeen = mutableListOf<String>()
      val archiveSeen = mutableListOf<String>()
      readerJob = async(Dispatchers.IO) {
        reader.readEvidencePagesSnapshot(
          ownerDeviceId = "snapshot-owner",
          bindingGeneration = 2,
          pageSize = 10,
          consumeLive = {
            liveSeen += it.eventId
            enteredLive.countDown()
            releaseLive.await()
          },
        ) { page ->
          archiveSeen += page.events.map { it.eventId }
          true
        }
      }
      assertTrue(enteredLive.await(5, TimeUnit.SECONDS), "reader must pause inside consumeLive")

      // consumeLive runs before the archive snapshot is requested, so this independent archive
      // write must succeed while the reader is paused. That proves the pause point holds no
      // archive lock, and any writer blocking below can only be the replay-store fence.
      withTimeout(5_000) {
        withContext(Dispatchers.IO) {
          NanoflowWidgetReplayArchiveStore(context).appendAll(listOf(event("probe", status = "needs-review")))
        }
      }

      writerJob = async(Dispatchers.IO) {
        writerEntered.countDown()
        try {
          writer.claim(pending, "runtime-writer")
        } finally {
          writerDone.countDown()
        }
      }
      assertTrue(writerEntered.await(5, TimeUnit.SECONDS), "writer must start while the reader is paused")
      // claim() edits only the DataStore journal; it takes no archive lock. Under the old
      // per-instance mutex it completed here; under the process fence it must stay blocked
      // until the reader releases consumeLive.
      assertFalse(writerDone.await(1, TimeUnit.SECONDS), "cross-instance claim must wait for the process-wide snapshot fence")

      releaseLive.countDown()
      val claimed = assertNotNull(withTimeout(5_000) { writerJob?.await() }, "claim must complete after the fence is released")
      withTimeout(5_000) { readerJob?.await() }
      assertEquals("processing", claimed.status)
      assertEquals(listOf(pending.eventId), liveSeen)
      assertEquals(listOf("event-seed", "event-probe"), archiveSeen)
    } finally {
      releaseLive.countDown()
      readerJob?.let { job -> runCatching { withTimeout(5_000) { job.await() } } }
      writerJob?.let { job -> runCatching { withTimeout(5_000) { job.await() } } }
      archive.clearForTest()
      context.widgetDataStore.edit { it.clear() }
    }
  }

  @Test
  fun `snapshot summary exposes the archive seed and the post-release live state exactly once`() = runBlocking {
    context.widgetDataStore.edit { it.clear() }
    val archive = NanoflowWidgetReplayArchiveStore(context)
    archive.clearForTest()
    val store = NanoflowWidgetReplayStore(context)
    val sequence = AtomicInteger(0)
    fun event(operationId: String, status: String) = NanoflowWidgetReplayEvent(
      eventId = "event-$operationId",
      operationId = operationId,
      kind = "focus-action",
      appWidgetId = 77,
      focusAction = NanoflowWidgetActionFactory.FOCUS_ACTION_COMPLETE,
      taskId = "task-$operationId",
      ownerDeviceId = "snapshot-owner",
      bindingGeneration = 2,
      status = status,
      createdAtMs = sequence.incrementAndGet().toLong(),
      updatedAtMs = sequence.incrementAndGet().toLong(),
    )
    try {
      val pending = event("live", status = "pending")
      archive.appendAll(listOf(event("seed", status = "needs-review")))
      store.persist(pending)
      assertNotNull(store.claim(pending, "runtime-1"))

      val ids = mutableListOf<String>()
      store.readEvidencePagesSnapshot(
        ownerDeviceId = "snapshot-owner",
        bindingGeneration = 2,
        pageSize = 10,
        consumeLive = { ids += it.eventId },
      ) { page ->
        ids += page.events.map { it.eventId }
        true
      }
      assertEquals(setOf("event-live", "event-seed"), ids.toSet())
      assertEquals(2, ids.size)
    } finally {
      archive.clearForTest()
      context.widgetDataStore.edit { it.clear() }
    }
  }

  @Test
  fun `evidence snapshot keeps a crash-window duplicate on both sources`() = runBlocking {
    context.widgetDataStore.edit { it.clear() }
    val archive = NanoflowWidgetReplayArchiveStore(context)
    archive.clearForTest()
    val store = NanoflowWidgetReplayStore(context)
    val sequence = AtomicInteger(0)
    fun event(operationId: String, status: String) = NanoflowWidgetReplayEvent(
      eventId = "event-$operationId",
      operationId = operationId,
      kind = "focus-action",
      appWidgetId = 77,
      focusAction = NanoflowWidgetActionFactory.FOCUS_ACTION_COMPLETE,
      taskId = "task-$operationId",
      ownerDeviceId = "snapshot-owner",
      bindingGeneration = 2,
      status = status,
      createdAtMs = sequence.incrementAndGet().toLong(),
      updatedAtMs = sequence.incrementAndGet().toLong(),
    )
    try {
      store.persist(event("shared", status = "pending"))
      archive.appendAll(listOf(event("shared", status = "needs-review")))

      val snapshot = store.readEvidenceSnapshot()
      assertEquals(listOf("event-shared"), snapshot.live.map { it.eventId })
      assertEquals(listOf("event-shared"), snapshot.archive.map { it.eventId })
      // The merged business read still projects one row for the same eventId.
      assertEquals(listOf("event-shared"), store.read().map { it.eventId })
    } finally {
      archive.clearForTest()
      context.widgetDataStore.edit { it.clear() }
    }
  }}
