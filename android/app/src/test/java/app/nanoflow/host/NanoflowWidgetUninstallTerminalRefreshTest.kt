package app.nanoflow.host

import android.content.Context
import android.content.SharedPreferences
import android.os.Looper
import androidx.datastore.preferences.core.edit
import androidx.work.Configuration
import androidx.work.CoroutineWorker
import androidx.work.ListenableWorker
import androidx.work.WorkInfo
import androidx.work.WorkManager
import androidx.work.WorkerFactory
import androidx.work.WorkerParameters
import androidx.work.testing.SynchronousExecutor
import androidx.work.testing.TestListenableWorkerBuilder
import androidx.work.testing.WorkManagerTestInitHelper
import androidx.work.workDataOf
import java.util.UUID
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.runBlocking
import org.junit.After
import org.junit.Before
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

/**
 * Terminal periodic-refresh contract for the launcher-removal drain: the 15-minute refresh must be
 * retired once the last widget and every actionable uninstall intent are gone, and must survive a
 * retry or another installed widget.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class NanoflowWidgetUninstallTerminalRefreshTest {
  private lateinit var context: Context
  private lateinit var secure: SharedPreferences

  @Before
  fun setUp(): Unit = runBlocking {
    context = RuntimeEnvironment.getApplication()
    context.widgetDataStore.edit { it.clear() }
    secure = context.getSharedPreferences(
      "uninstall-terminal-refresh-${System.nanoTime()}",
      Context.MODE_PRIVATE,
    )
    secure.edit().clear().commit()
    NanoflowWidgetUninstallVault.factoryForTest = { NanoflowWidgetUninstallVault(context, secure) }
    val configuration = Configuration.Builder()
      .setExecutor(SynchronousExecutor())
      .setTaskExecutor(SynchronousExecutor())
      .setWorkerFactory(NoopRefreshWorkerFactory())
      .build()
    WorkManagerTestInitHelper.initializeTestWorkManager(context, configuration)
    NanoflowWidgetLifecycleCallbackProcessCoordinator.installedWidgetIdsProviderForTest = { emptySet() }
    NanoflowWidgetUninstallWorker.networkAvailableProviderForTest = { true }
  }

  @After
  fun tearDown(): Unit = runBlocking {
    NanoflowWidgetUninstallWorker.remoteProviderForTest = null
    NanoflowWidgetUninstallWorker.networkAvailableProviderForTest = null
    NanoflowWidgetUninstallVault.factoryForTest = null
    NanoflowWidgetLifecycleCallbackProcessCoordinator.installedWidgetIdsProviderForTest = null
    context.widgetDataStore.edit { it.clear() }
    secure.edit().clear().commit()
    WorkManagerTestInitHelper.closeWorkDatabase()
  }

  @Test
  fun `final uninstall retires the periodic refresh`() = runBlocking {
    val outbox = NanoflowWidgetUninstallOutbox(context)
    seedIntent(outbox, host = 701)
    enablePeriodicRefresh()
    assertEquals(WorkInfo.State.ENQUEUED, periodicState())

    NanoflowWidgetUninstallWorker.remoteProviderForTest = {
      NanoflowWidgetUninstallRemote { _, _ -> NanoflowWidgetUninstallRemoteResult.Uninstalled }
    }
    assertEquals(ListenableWorker.Result.success(), buildWorker().doWork())

    assertTrue(outbox.read().isEmpty())
    assertEquals(WorkInfo.State.CANCELLED, periodicState())
  }

  @Test
  fun `recovery retires the periodic refresh when nothing remains`() = runBlocking {
    enablePeriodicRefresh()
    assertEquals(WorkInfo.State.ENQUEUED, periodicState())

    assertTrue(NanoflowWidgetUninstallRecovery.resumeIfNeeded(context))

    assertEquals(WorkInfo.State.CANCELLED, periodicState())
  }
  @Test
  fun `a retry keeps the periodic refresh`() = runBlocking {
    val outbox = NanoflowWidgetUninstallOutbox(context)
    seedIntent(outbox, host = 702)
    enablePeriodicRefresh()

    NanoflowWidgetUninstallWorker.remoteProviderForTest = {
      NanoflowWidgetUninstallRemote { _, _ ->
        NanoflowWidgetUninstallRemoteResult.Retryable("TRANSPORT_ERROR")
      }
    }
    assertEquals(ListenableWorker.Result.retry(), buildWorker().doWork())

    assertEquals(1, outbox.read().size)
    assertEquals(WorkInfo.State.ENQUEUED, periodicState())
  }

  @Test
  fun `worker does not claim or read credentials when no validated network exists`() = runBlocking {
    val outbox = NanoflowWidgetUninstallOutbox(context)
    seedIntent(outbox, host = 705)
    NanoflowWidgetUninstallWorker.networkAvailableProviderForTest = { false }
    NanoflowWidgetUninstallWorker.remoteProviderForTest = {
      NanoflowWidgetUninstallRemote { _, _ -> error("remote must not be called") }
    }

    assertEquals(ListenableWorker.Result.retry(), buildWorker().doWork())

    val pending = outbox.read().single()
    assertEquals("pending", pending.status)
    assertEquals(0, pending.attemptCount)
  }

  @Test
  fun `another installed widget keeps the periodic refresh`() = runBlocking {
    val outbox = NanoflowWidgetUninstallOutbox(context)
    seedIntent(outbox, host = 703)
    NanoflowWidgetLifecycleCallbackProcessCoordinator.installedWidgetIdsProviderForTest = { setOf(704) }
    enablePeriodicRefresh()

    NanoflowWidgetUninstallWorker.remoteProviderForTest = {
      NanoflowWidgetUninstallRemote { _, _ -> NanoflowWidgetUninstallRemoteResult.Uninstalled }
    }
    assertEquals(ListenableWorker.Result.success(), buildWorker().doWork())

    assertTrue(outbox.read().isEmpty())
    assertEquals(WorkInfo.State.ENQUEUED, periodicState())
  }

  private suspend fun seedIntent(outbox: NanoflowWidgetUninstallOutbox, host: Int) {
    val pending = NanoflowWidgetUninstallIntent(
      operationId = UUID.randomUUID().toString(),
      appWidgetId = host,
      instanceId = UUID.randomUUID().toString(),
      hostInstanceId = host.toString(),
      sizeBucket = "4x2",
      deviceId = UUID.randomUUID().toString(),
      installationId = UUID.randomUUID().toString(),
      bindingGeneration = 7,
      apiOrigin = "https://example.supabase.co",
      createdAtMs = 1_800_000_000_000L,
    )
    outbox.put(pending)
    NanoflowWidgetUninstallVault(context, secure).put(
      pending.operationId,
      NanoflowWidgetUninstallCredential("token", "secret", pending.apiOrigin),
    )
  }

  private fun buildWorker(): NanoflowWidgetUninstallWorker =
    TestListenableWorkerBuilder<NanoflowWidgetUninstallWorker>(context)
      .setInputData(
        workDataOf(
          NanoflowWidgetUninstallWorker.SCHEDULE_VERSION_KEY to
            NanoflowWidgetUninstallWorker.SCHEDULE_VERSION,
        ),
      )
      .build()

  private fun enablePeriodicRefresh() {
    NanoflowWidgetRefreshWorker.syncPeriodicRefresh(context, enabled = true)
    shadowOf(Looper.getMainLooper()).idle()
  }

  private fun periodicState(): WorkInfo.State {
    shadowOf(Looper.getMainLooper()).idle()
    return WorkManager.getInstance(context)
      .getWorkInfosForUniqueWork(NanoflowWidgetRefreshWorker.UNIQUE_PERIODIC_WORK_NAME)
      .get(5, TimeUnit.SECONDS)
      .single()
      .state
  }

  private class NoopRefreshWorker(
    appContext: Context,
    workerParams: WorkerParameters,
  ) : CoroutineWorker(appContext, workerParams) {
    override suspend fun doWork(): Result = Result.success()
  }

  private class NoopRefreshWorkerFactory : WorkerFactory() {
    override fun createWorker(
      appContext: Context,
      workerClassName: String,
      workerParameters: WorkerParameters,
    ): ListenableWorker? =
      if (workerClassName == NanoflowWidgetRefreshWorker::class.java.name) {
        NoopRefreshWorker(appContext, workerParameters)
      } else {
        null
      }
  }
}
