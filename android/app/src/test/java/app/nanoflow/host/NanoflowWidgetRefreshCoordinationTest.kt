package app.nanoflow.host

import android.content.Context
import androidx.test.core.app.ApplicationProvider
import androidx.work.Configuration
import androidx.work.CoroutineWorker
import androidx.work.ListenableWorker
import androidx.work.NetworkType
import androidx.work.WorkInfo
import androidx.work.WorkManager
import androidx.work.WorkerFactory
import androidx.work.WorkerParameters
import androidx.work.testing.TestListenableWorkerBuilder
import androidx.work.workDataOf
import androidx.work.testing.SynchronousExecutor
import androidx.work.testing.WorkManagerTestInitHelper
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executor
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.async
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import org.junit.After
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertFailsWith
import kotlin.test.assertTrue

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class NanoflowWidgetRefreshCoordinationTest {
  private val context: Context = ApplicationProvider.getApplicationContext()
  private var workManagerInitialized = false

  @After
  fun closeWorkManager() {
    if (workManagerInitialized) {
      WorkManagerTestInitHelper.closeWorkDatabase()
    }
  }

  @Test
  fun `same widget issue stays nonblocking while another ticket is applying`() = runBlocking {
    val registry = NanoflowWidgetAuthoritativeRefreshAttemptRegistry()
    val owner = NanoflowWidgetBindingIdentity("device-a", 7)
    val first = registry.issue(owner, bindingEpoch = 11, appWidgetId = 42)
    val entered = CountDownLatch(1)
    val release = CountDownLatch(1)
    val publishing = async(Dispatchers.Default) {
      registry.commitIfCurrent(first) {
        entered.countDown()
        assertTrue(release.await(5, TimeUnit.SECONDS))
      }
    }
    assertTrue(entered.await(5, TimeUnit.SECONDS))

    val newer = withTimeout(2_000) {
      async(Dispatchers.Default) {
        registry.issue(owner, bindingEpoch = 11, appWidgetId = 42)
      }.await()
    }
    assertFalse(first.isCurrent())
    release.countDown()
    assertTrue(publishing.await())
    assertTrue(registry.commitIfCurrent(newer) {})
  }

  @Test
  fun `an exception outside refresh orchestration retries without hiding cancellation`() = runBlocking {
    var attempts = 0
    val failures = mutableListOf<String?>()
    suspend fun refresh() = NanoflowWidgetRefreshExecution.retryOnUnexpectedFailure(
      reportFailure = {
        failures += it.message
        throw IllegalStateException("telemetry failed")
      },
    ) {
      if (++attempts == 1) throw java.io.IOException("failed to read refresh state")
      ListenableWorker.Result.success()
    }

    assertEquals(ListenableWorker.Result.retry(), refresh())
    assertEquals(ListenableWorker.Result.success(), refresh())
    assertEquals(listOf<String?>("failed to read refresh state"), failures)

    assertFailsWith<CancellationException> {
      NanoflowWidgetRefreshExecution.retryOnUnexpectedFailure(reportFailure = { failures += it.message }) {
        throw CancellationException("Android stopped this worker")
      }
    }
    assertEquals(1, failures.size)
  }

  @Test
  fun `confirmed Focus actions chain a follow-up refresh for the same session`() {
    val workerExecutor = HoldingExecutor()
    val configuration = Configuration.Builder()
      .setExecutor(workerExecutor)
      .setTaskExecutor(SynchronousExecutor())
      .build()
    WorkManagerTestInitHelper.initializeTestWorkManager(context, configuration)
    workManagerInitialized = true
    val sessionId = "33c7d229-1a62-4ed8-b79d-67a97be7cc42"

    NanoflowWidgetRefreshWorker.enqueueFocusActionRefresh(context, "focus-wait-front", 42, sessionId)
    NanoflowWidgetRefreshWorker.enqueueFocusActionRefresh(context, "focus-complete-front", 42, sessionId)

    val work = WorkManager.getInstance(context)
      .getWorkInfosForUniqueWork("nanoflow-widget-refresh-focus-$sessionId")
      .get(5, TimeUnit.SECONDS)
    assertEquals(2, work.size)
    assertEquals(2, work.map { it.id }.distinct().size)
  }

  @Test
  fun `Focus push signals coalesce per session alongside action confirmation`() = runBlocking {
    val configuration = Configuration.Builder()
      .setExecutor(HoldingExecutor())
      .setTaskExecutor(SynchronousExecutor())
      .build()
    WorkManagerTestInitHelper.initializeTestWorkManager(context, configuration)
    workManagerInitialized = true
    val workManager = WorkManager.getInstance(context)
    val sessionId = "33c7d229-1a62-4ed8-b79d-67a97be7cc42"
    val otherSessionId = "33c7d229-1a62-4ed8-b79d-67a97be7cc43"

    NanoflowWidgetRefreshWorker.enqueueFocusActionRefresh(context, "focus-receipt-confirmed", 42, sessionId)
    val actionName = "nanoflow-widget-refresh-focus-$sessionId"
    val actionWork = workManager.active(actionName).single()
    NanoflowWidgetRefreshWorker.enqueueFocusHintRefresh(context, "widget-dirty-push-focus", sessionId)
    val signalName = NanoflowWidgetPushSignalWorker.signalName(sessionId)
    val firstSignal = workManager.active(signalName).single()
    NanoflowWidgetRefreshWorker.enqueueFocusHintRefresh(context, "widget-dirty-push-focus", sessionId)
    assertTrue(workManager.active(signalName).single().id != firstSignal.id)

    signal(sessionId)
    signal(otherSessionId)
    val refreshName = NanoflowWidgetPushSignalWorker.refreshName(sessionId)
    val otherRefreshName = NanoflowWidgetPushSignalWorker.refreshName(otherSessionId)
    val refresh = workManager.active(refreshName).single()
    val otherRefresh = workManager.active(otherRefreshName).single()
    repeat(16) { signal(sessionId) }
    val activeRefreshes = workManager.active(refreshName)
    assertTrue(activeRefreshes.any { it.id == refresh.id })
    assertTrue(activeRefreshes.size <= 2)
    assertEquals(otherRefresh.id, workManager.active(otherRefreshName).single().id)
    assertEquals(actionWork.id, workManager.active(actionName).single().id)
  }

  @Test
  fun `a running Focus refresh finishes and a burst adds just one follow-up`() = runBlocking {
    verifyRunningRefresh("33c7d229-1a62-4ed8-b79d-67a97be7cc42")
  }

  @Test
  fun `a running whole widget push refresh retains one follow-up through completion`() = runBlocking {
    verifyRunningRefresh(null)
  }

  @Test
  fun `a new Focus push wakes a refresh in offline backoff`() = runBlocking {
    verifyPushWakesBackoff("33c7d229-1a62-4ed8-b79d-67a97be7cc42")
  }

  @Test
  fun `a new whole widget push wakes a refresh in offline backoff`() = runBlocking {
    verifyPushWakesBackoff(null)
  }

  private suspend fun verifyPushWakesBackoff(sessionId: String?) {
    val attempts = AtomicInteger()
    val resumed = CompletableDeferred<Unit>()
    val configuration = Configuration.Builder()
      .setExecutor(SynchronousExecutor())
      .setTaskExecutor(SynchronousExecutor())
      .setWorkerFactory(object : WorkerFactory() {
        override fun createWorker(context: Context, name: String, params: WorkerParameters): ListenableWorker? =
          if (name != NanoflowWidgetRefreshWorker::class.java.name) null
          else object : CoroutineWorker(context, params) {
            override suspend fun doWork(): Result {
              if (attempts.incrementAndGet() == 1) return Result.retry()
              resumed.complete(Unit)
              return Result.success()
            }
          }
      })
      .build()
    WorkManagerTestInitHelper.initializeTestWorkManager(context, configuration)
    workManagerInitialized = true
    val manager = WorkManager.getInstance(context)
    val name = NanoflowWidgetPushSignalWorker.refreshName(sessionId)
    signal(sessionId)
    val first = manager.active(name).single()
    assertEquals(NetworkType.CONNECTED, first.constraints.requiredNetworkType)
    assertEquals(0, attempts.get())
    // An additional push arriving without connectivity must share the parked refresh.
    repeat(4) { signal(sessionId) }
    assertEquals(first.id, manager.active(name).single().id)
    markConnected(first)
    val original = withTimeout(5_000) {
      var pending = manager.active(name).singleOrNull()
      while (pending?.state != WorkInfo.State.ENQUEUED || pending.runAttemptCount == 0) {
        delay(10)
        pending = manager.active(name).singleOrNull()
      }
      checkNotNull(pending)
    }
    assertTrue(original.nextScheduleTimeMillis > System.currentTimeMillis())
    signal(sessionId)
    markConnected(manager.active(name).single())
    withTimeout(5_000) { resumed.await() }
    withTimeout(5_000) { while (manager.active(name).isNotEmpty()) delay(10) }
    val completed = manager.getWorkInfosForUniqueWork(name).get(5, TimeUnit.SECONDS)
      .single { it.state == WorkInfo.State.SUCCEEDED }
    assertTrue(completed.id != original.id)
    assertEquals(2, attempts.get())
  }

  private suspend fun verifyRunningRefresh(sessionId: String?) {
    val entered = CompletableDeferred<Unit>()
    val release = CompletableDeferred<Unit>()
    val configuration = Configuration.Builder()
      .setExecutor(SynchronousExecutor())
      .setTaskExecutor(SynchronousExecutor())
      .setWorkerFactory(object : WorkerFactory() {
        override fun createWorker(context: Context, name: String, params: WorkerParameters): ListenableWorker? =
          if (name != NanoflowWidgetRefreshWorker::class.java.name) null
          else object : CoroutineWorker(context, params) {
            override suspend fun doWork(): Result {
              entered.complete(Unit)
              release.await()
              return Result.success()
            }
          }
      })
      .build()
    WorkManagerTestInitHelper.initializeTestWorkManager(context, configuration)
    workManagerInitialized = true
    val manager = WorkManager.getInstance(context)
    val refreshName = NanoflowWidgetPushSignalWorker.refreshName(sessionId)
    signal(sessionId)
    markConnected(manager.active(refreshName).single())
    try {
      withTimeout(5_000) { entered.await() }
      val first = manager.active(refreshName).single()
      assertEquals(WorkInfo.State.RUNNING, first.state)
      repeat(16) { signal(sessionId) }
      val active = manager.active(refreshName)
      assertEquals(first.id, active.single { it.state == WorkInfo.State.RUNNING }.id)
      val successor = active.single { it.id != first.id }
      assertEquals(WorkInfo.State.BLOCKED, successor.state)
      markConnected(successor)
    } finally {
      release.complete(Unit)
    }
    withTimeout(5_000) {
      while (manager.active(refreshName).isNotEmpty()) delay(10)
    }
    assertEquals(2, manager.getWorkInfosForUniqueWork(refreshName).get(5, TimeUnit.SECONDS)
      .count { it.state == WorkInfo.State.SUCCEEDED })
  }

  private fun markConnected(work: WorkInfo) {
    checkNotNull(WorkManagerTestInitHelper.getTestDriver(context)).setAllConstraintsMet(work.id)
  }

  private suspend fun signal(sessionId: String?) {
    val input = if (sessionId == null) {
      workDataOf("reason" to "widget-push-messages-deleted")
    } else {
      workDataOf(
        "reason" to "widget-dirty-push-focus",
        NanoflowWidgetTargetedRefresh.FOCUS_REFRESH_SESSION_KEY to sessionId,
      )
    }
    val result = TestListenableWorkerBuilder<NanoflowWidgetPushSignalWorker>(context)
      .setInputData(input).build().doWork()
    assertEquals(ListenableWorker.Result.success(), result)
  }

  private fun WorkManager.active(name: String) = getWorkInfosForUniqueWork(name)
    .get(5, TimeUnit.SECONDS).filter { !it.state.isFinished }

  private class HoldingExecutor : Executor {
    val commands = mutableListOf<Runnable>()
    override fun execute(command: Runnable) {
      commands += command
    }
  }
}
