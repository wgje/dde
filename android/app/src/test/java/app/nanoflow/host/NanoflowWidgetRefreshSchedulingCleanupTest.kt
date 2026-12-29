package app.nanoflow.host

import android.content.Context
import androidx.test.core.app.ApplicationProvider
import androidx.work.Configuration
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.WorkInfo
import androidx.work.WorkManager
import androidx.work.testing.SynchronousExecutor
import androidx.work.testing.WorkManagerTestInitHelper
import java.util.concurrent.TimeUnit
import org.junit.After
import org.junit.Test
import java.util.concurrent.Executor
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import kotlin.test.assertEquals
import kotlin.test.assertTrue

@RunWith(RobolectricTestRunner::class)
class NanoflowWidgetRefreshSchedulingCleanupTest {
  private val context: Context = ApplicationProvider.getApplicationContext()

  @After
  fun close() {
    WorkManagerTestInitHelper.closeWorkDatabase()
  }

  @Test
  fun `package update cancels legacy per-widget schedules without cancelling new global work`() {
    val configuration = Configuration.Builder()
      .setExecutor(Executor { })
      .setTaskExecutor(SynchronousExecutor())
      .build()
    WorkManagerTestInitHelper.initializeTestWorkManager(context, configuration)
    val workManager = WorkManager.getInstance(context)
    val legacyGate = "nanoflow-widget-gate-read-cooldown-42"
    val legacyBurst = "nanoflow-widget-twa-session-burst-all-0"
    val newGate = "nanoflow-widget-gate-read-cooldown"
    listOf(legacyGate, legacyBurst, newGate).forEach { name ->
      workManager.enqueueUniqueWork(
        name,
        androidx.work.ExistingWorkPolicy.KEEP,
        OneTimeWorkRequestBuilder<NanoflowWidgetRefreshWorker>()
          .setInitialDelay(1, TimeUnit.HOURS)
          .build(),
      ).result.get(5, TimeUnit.SECONDS)
    }

    NanoflowWidgetRefreshSchedulingCleanup
      .cancelLegacyPerWidgetSchedules(context, intArrayOf(42))
      .forEach { it.result.get(5, TimeUnit.SECONDS) }

    val cancelled = workManager.getWorkInfosForUniqueWork(legacyGate).get(5, TimeUnit.SECONDS)
    val cancelledBurst = workManager.getWorkInfosForUniqueWork(legacyBurst).get(5, TimeUnit.SECONDS)
    val preserved = workManager.getWorkInfosForUniqueWork(newGate).get(5, TimeUnit.SECONDS)
    assertEquals(WorkInfo.State.CANCELLED, cancelled.single().state)
    assertEquals(WorkInfo.State.CANCELLED, cancelledBurst.single().state)
    assertEquals(1, preserved.size)
    assertTrue(preserved.single().state != WorkInfo.State.CANCELLED)
  }
}
