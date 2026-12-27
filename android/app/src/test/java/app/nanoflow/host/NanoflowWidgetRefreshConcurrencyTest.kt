package app.nanoflow.host

import java.util.Collections
import java.util.concurrent.atomic.AtomicInteger
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.collect
import kotlinx.coroutines.flow.toList
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertTrue

class NanoflowWidgetRefreshConcurrencyTest {
  @Test
  fun `widget fetches are bounded and emitted in priority order`() = runBlocking {
    val active = AtomicInteger(0)
    val peak = AtomicInteger(0)
    val ids = (1..10).toList()

    val results = NanoflowWidgetTargetedRefresh.refreshInOrder(ids) { appWidgetId ->
      val current = active.incrementAndGet()
      peak.updateAndGet { maxOf(it, current) }
      delay(40)
      active.decrementAndGet()
      appWidgetId * 10
    }.toList()

    assertEquals(ids.map { it * 10 }, results)
    assertTrue(peak.get() in 2..4, "expected bounded parallel fetch, peak=${peak.get()}")
  }

  @Test
  fun `one widget failure does not cancel higher priority publications`() = runBlocking {
    val emitted = mutableListOf<Int>()

    val failure = assertFailsWith<IllegalStateException> {
      NanoflowWidgetTargetedRefresh.refreshInOrder(listOf(1, 2, 3, 4, 5)) { appWidgetId ->
        if (appWidgetId == 2) error("second widget failed")
        appWidgetId
      }.collect { emitted += it }
    }

    assertEquals("second widget failed", failure.message)
    assertEquals(listOf(1, 3, 4, 5), emitted)
  }

  @Test
  fun `priority workers claim the first ids before lower priority work`() = runBlocking {
    val started = Collections.synchronizedList(mutableListOf<Int>())
    val release = CompletableDeferred<Unit>()
    val flow = NanoflowWidgetTargetedRefresh.refreshInOrder((1..8).toList()) { appWidgetId ->
      started += appWidgetId
      release.await()
      appWidgetId
    }
    val collector = launch(Dispatchers.Default) { flow.collect {} }
    try {
      withTimeout(2_000) {
        while (started.size < 4) delay(10)
      }
      assertEquals(setOf(1, 2, 3, 4), started.toSet())
    } finally {
      release.complete(Unit)
      collector.join()
    }
  }

  @Test
  fun `first list notification starts immediately and later widgets coalesce`() = runBlocking {
    val firstEntered = CompletableDeferred<Unit>()
    val release = CompletableDeferred<Unit>()
    val batches = Channel<List<Int>>(Channel.UNLIMITED)
    val queue = NanoflowWidgetActionListNotificationQueue(
      notifyBatch = { ids ->
        batches.trySend(ids.toList())
        if (ids.contentEquals(intArrayOf(1))) {
          firstEntered.complete(Unit)
          runBlocking { release.await() }
        }
      },
      dispatcher = Dispatchers.Default,
    )
    try {
      queue.enqueue(1)
      withTimeout(2_000) { firstEntered.await() }
      queue.enqueue(2)
      queue.enqueue(3)
      queue.enqueue(2)
      release.complete(Unit)
      assertEquals(listOf(1), withTimeout(2_000) { batches.receive() })
      assertEquals(listOf(2, 3), withTimeout(2_000) { batches.receive() })
    } finally {
      release.complete(Unit)
      queue.close()
    }
  }
}