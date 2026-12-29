package app.nanoflow.host

import androidx.work.Configuration
import androidx.work.NetworkType
import androidx.work.WorkInfo
import androidx.work.WorkManager
import androidx.work.testing.SynchronousExecutor
import androidx.work.testing.WorkManagerTestInitHelper
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.runBlocking
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlin.test.assertSame
import kotlin.test.assertTrue

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class NanoflowWidgetGateReplayTest {
  @Test
  fun `valid receipt confirms only the captured action and identity`() {
    val receipt = """{"ok":true,"operationId":"operation-fixture","entryId":"fixture","action":"read"}"""
    fun classify(status: Int, body: String = receipt, id: String = "fixture") =
      classifyWidgetGateDelivery(status, body, id, BlackBoxEntryAction.READ, "operation-fixture")
    assertEquals(WidgetGateDelivery.CONFIRMED, classify(200))
    assertEquals(WidgetGateDelivery.RETRY, classify(200, id = "different"))
    assertEquals(
      WidgetGateDelivery.RETRY,
      classifyWidgetGateDelivery(
        200,
        receipt.replace("operation-fixture", "operation-other"),
        "fixture",
        BlackBoxEntryAction.READ,
        "operation-fixture",
      ),
    )
    assertEquals(WidgetGateDelivery.RETRY, classify(200, "{}"))
    assertEquals(WidgetGateDelivery.RETRY, classify(429))
    assertEquals(WidgetGateDelivery.RETRY, classify(503))
    assertEquals(WidgetGateDelivery.REJECTED, classify(401))
    assertEquals(WidgetGateDelivery.REJECTED, classify(409))
  }

  @Test
  fun `stopped request preserves unresolved evidence when the retry budget runs out`() {
    assertEquals("failed", WidgetGateDelivery.RETRY.settlement(MAX_WIDGET_GATE_ATTEMPTS - 1).status)
    assertEquals("needs-review", WidgetGateDelivery.RETRY.settlement(MAX_WIDGET_GATE_ATTEMPTS).status)
    assertEquals("finished", WidgetGateDelivery.CONFIRMED.settlement(MAX_WIDGET_GATE_ATTEMPTS).status)
    assertEquals("rejected", WidgetGateDelivery.REJECTED.settlement(1).status)
  }

  @Test
  fun `summary refresh cannot resurrect an offline action for the same instance`() {
    val first = WidgetGatePreview(entryId = "fixture", content = "fixture", valid = true)
    val second = WidgetGatePreview(entryId = "existing", content = "existing", valid = true)
    val summary = WidgetSummaryResponse(
      blackBox = WidgetBlackBoxSummary(2, 2, previews = listOf(first, second), gatePreview = first),
    )
    val binding = StoredWidgetBinding("test", "gate-device", 4, "2030-01-01T00:00:00Z")
    val pending = event("new-action").copy(status = "failed")
    val wrongGeneration = pending.copy(bindingGeneration = 3)
    val wrongInstance = pending.copy(appWidgetInstanceId = "old-instance")
    assertSame(summary, projectPendingWidgetGateActions(summary, listOf(wrongGeneration, wrongInstance), 10, WidgetReplayIdentity("instance"), binding))
    val projected = projectPendingWidgetGateActions(summary, listOf(pending, pending), 10, WidgetReplayIdentity("instance"), binding)
    assertEquals(listOf(second), projected.blackBox.previews)
    assertEquals(1, projected.blackBox.pendingCount)
    val installed = WidgetReplayIdentity("instance", "current-activation")
    assertSame(summary, projectPendingWidgetGateActions(summary, listOf(pending, pending.copy(appWidgetActivationId = "old-activation")), 10, installed, binding))
    val current = pending.copy(appWidgetActivationId = "current-activation")
    assertEquals(1, projectPendingWidgetGateActions(summary, listOf(current), 10, installed, binding).blackBox.pendingCount)
    assertSame(summary, projectPendingWidgetGateActions(summary, listOf(pending.copy(status = "rejected")), 10, WidgetReplayIdentity("instance"), binding))
  }

  @Test
  fun `targeted restart recovery preserves operation and skips other queued events`() = runBlocking {
    val store = NanoflowWidgetReplayStore(RuntimeEnvironment.getApplication())
    val target = event("recover-me")
    val other = event("unrelated")
    store.persist(target)
    store.persist(other)
    val claimed = store.claim(target, "dead-process")!!
    assertNull(store.takeover("wrong-device", 4, "current-process", target.eventId).singleOrNull())
    assertNull(store.takeover("gate-device", 5, "current-process", target.eventId).singleOrNull())
    val recovered = store.takeover("gate-device", 4, "current-process", target.eventId).single()
    assertEquals(target.operationId, recovered.operationId)
    assertEquals(target.appWidgetInstanceId, recovered.appWidgetInstanceId)
    assertEquals(claimed.attemptCount, recovered.attemptCount)
    assertEquals(other, store.read().single { it.eventId == other.eventId })
    store.claim(recovered, "current-process")!!
    assertNull(store.claim(recovered, "current-process"))
    store.update(target.eventId, "finished", runtimeId = "current-process")
    assertNull(store.takeover("gate-device", 4, "current-process", target.eventId).singleOrNull())
  }

  @Test
  fun `network constrained work is durable and duplicate schedules keep one active work item`() {
    val context = RuntimeEnvironment.getApplication()
    val configuration = Configuration.Builder()
      .setExecutor { }
      .setTaskExecutor(SynchronousExecutor())
      .build()
    WorkManagerTestInitHelper.initializeTestWorkManager(context, configuration)
    try {
      val identity = "replay-work-identity"
      repeat(2) { NanoflowWidgetGateReplayWorker.schedule(context, identity).result.get(5, TimeUnit.SECONDS) }
      val work = WorkManager.getInstance(context).getWorkInfosForUniqueWork("nanoflow-gate-$identity")
        .get(5, TimeUnit.SECONDS).single()
      assertEquals(NetworkType.CONNECTED, work.constraints.requiredNetworkType)
      assertTrue(work.state == WorkInfo.State.ENQUEUED || work.state == WorkInfo.State.RUNNING)
    } finally {
      WorkManagerTestInitHelper.closeWorkDatabase()
    }
  }

  @Test
  fun `unconfirmed action remains inspectable after terminal history rolls over`() = runBlocking {
    val store = NanoflowWidgetReplayStore(RuntimeEnvironment.getApplication())
    val unresolved = event("needs-review").copy(status = "needs-review")
    store.persist(unresolved)
    repeat(65) { store.persist(event("finished-$it").copy(status = "finished")) }
    assertEquals(unresolved, store.read().single { it.eventId == unresolved.eventId })
    assertEquals(64, store.read().count { it.eventId.startsWith("finished-") })
    assertNull(store.takeover("gate-device", 4, "current-process", unresolved.eventId).singleOrNull())
  }

  private fun event(id: String) = NanoflowWidgetReplayEvent(
    eventId = id, operationId = "operation-$id", kind = "gate-action", appWidgetId = 10,
    gateAction = NanoflowWidgetActionFactory.GATE_ACTION_READ, entryId = "fixture", ownerDeviceId = "gate-device",
    bindingGeneration = 4, appWidgetInstanceId = "instance", createdAtMs = 1, updatedAtMs = 1,
  )
}
