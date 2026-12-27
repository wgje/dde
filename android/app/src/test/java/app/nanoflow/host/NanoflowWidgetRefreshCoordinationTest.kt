package app.nanoflow.host

import android.content.Context
import androidx.test.core.app.ApplicationProvider
import androidx.work.Configuration
import androidx.work.WorkManager
import androidx.work.testing.SynchronousExecutor
import androidx.work.testing.WorkManagerTestInitHelper
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executor
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.Dispatchers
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

  private class HoldingExecutor : Executor {
    val commands = mutableListOf<Runnable>()
    override fun execute(command: Runnable) {
      commands += command
    }
  }
}
