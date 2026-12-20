package app.nanoflow.host

import android.content.Context
import android.os.Looper
import androidx.datastore.preferences.core.edit
import androidx.work.BackoffPolicy
import androidx.work.Configuration
import androidx.work.NetworkType
import androidx.work.WorkInfo
import androidx.work.ExistingWorkPolicy
import androidx.work.ListenableWorker
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.workDataOf
import androidx.work.testing.SynchronousExecutor
import androidx.work.testing.TestListenableWorkerBuilder
import androidx.work.testing.WorkManagerTestInitHelper
import java.util.UUID
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.runBlocking
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

/** Scheduling contract for the durable launcher-removal outbox. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class NanoflowWidgetUninstallSchedulingTest {
  private fun withWorkManager(block: suspend (Context) -> Unit) = runBlocking {
    val context = RuntimeEnvironment.getApplication()
    val configuration = Configuration.Builder()
      .setExecutor { }
      .setTaskExecutor(SynchronousExecutor())
      .build()
    WorkManagerTestInitHelper.initializeTestWorkManager(context, configuration)
    try {
      context.widgetDataStore.edit { it.clear() }
      block(context)
    } finally {
      WorkManagerTestInitHelper.closeWorkDatabase()
    }
  }

  private fun infos(context: Context): List<WorkInfo> {
    // WorkManager posts part of the enqueue transaction to the main looper in Robolectric.
    shadowOf(Looper.getMainLooper()).idle()
    return WorkManager.getInstance(context)
      .getWorkInfosForUniqueWork(NanoflowWidgetUninstallWorker.UNIQUE_WORK_NAME)
      .get(5, TimeUnit.SECONDS)
  }

  private fun intent(host: Int) = NanoflowWidgetUninstallIntent(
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

  @Test
  fun `capture work waits for connectivity and uses exponential backoff`() = withWorkManager { context ->
    NanoflowWidgetUninstallWorker.enqueue(context)

    val request = NanoflowWidgetUninstallWorker.buildRequest()
    assertEquals(NetworkType.CONNECTED, request.workSpec.constraints.requiredNetworkType)
    assertEquals(BackoffPolicy.EXPONENTIAL, request.workSpec.backoffPolicy)
    assertEquals(
      TimeUnit.SECONDS.toMillis(NanoflowWidgetUninstallWorker.BACKOFF_SECONDS),
      request.workSpec.backoffDelayDuration,
    )

    val queued = infos(context).single()
    assertEquals(NetworkType.CONNECTED, queued.constraints.requiredNetworkType)
    assertEquals(WorkInfo.State.ENQUEUED, queued.state)
  }

  @Test
  fun `each capture stays durable while one unique chain drains all open intents`() =
    withWorkManager { context ->
        val outbox = NanoflowWidgetUninstallOutbox(context)
        outbox.put(intent(host = 401))
        NanoflowWidgetUninstallWorker.enqueue(context)
        outbox.put(intent(host = 402))
        NanoflowWidgetUninstallWorker.enqueue(context)

        // A single drain reads every open intent, so two distinct captures append two nodes.
        assertEquals(setOf(401, 402), outbox.read().map { it.appWidgetId }.toSet())
        val work = infos(context)
        assertEquals(2, work.size)
        assertTrue(work.all { it.constraints.requiredNetworkType == NetworkType.CONNECTED })
    }

  @Test
  fun `legacy unversioned work forwards the durable outbox without touching the transport`() =
    withWorkManager { context ->
      val outbox = NanoflowWidgetUninstallOutbox(context)
      outbox.put(intent(host = 501))

      val worker = TestListenableWorkerBuilder<NanoflowWidgetUninstallWorker>(context)
        .setInputData(workDataOf("reason" to "widget-deleted"))
        .build()
      assertEquals(ListenableWorker.Result.success(), worker.doWork())

      val queued = infos(context).single()
      assertEquals(NetworkType.CONNECTED, queued.constraints.requiredNetworkType)
      assertEquals(WorkInfo.State.ENQUEUED, queued.state)

      // The legacy node handed off only; it neither drained nor spent a retry attempt.
      val retained = outbox.read().single()
      assertEquals("pending", retained.status)
      assertEquals(0, retained.attemptCount)
    }

  @Test
  fun `legacy unversioned work stays inert when the outbox has nothing open`() =
    withWorkManager { context ->
      val worker = TestListenableWorkerBuilder<NanoflowWidgetUninstallWorker>(context)
        .setInputData(workDataOf("reason" to "widget-deleted"))
        .build()

      assertEquals(ListenableWorker.Result.success(), worker.doWork())

      assertTrue(infos(context).isEmpty())
    }

  @Test
  fun `package replacement arms the constrained queue with no widget and no launch`() =
    withWorkManager { context ->
      NanoflowWidgetUninstallOutbox(context).put(intent(host = 502))

      val worker = TestListenableWorkerBuilder<NanoflowWidgetPackageReinflateWorker>(context).build()
      assertEquals(ListenableWorker.Result.success(), worker.doWork())

      val queued = infos(context).single()
      assertEquals(NetworkType.CONNECTED, queued.constraints.requiredNetworkType)
      assertEquals(WorkInfo.State.ENQUEUED, queued.state)
    }

  @Test
  fun `durable handoff retires the legacy chain only after the new queue is armed`() =
    withWorkManager { context ->
      NanoflowWidgetUninstallOutbox(context).put(intent(host = 503))
      WorkManager.getInstance(context).enqueueUniqueWork(
        NanoflowWidgetUninstallWorker.LEGACY_UNIQUE_WORK_NAME,
        ExistingWorkPolicy.KEEP,
        OneTimeWorkRequestBuilder<NanoflowWidgetUninstallWorker>()
          .setInputData(workDataOf("reason" to "widget-deleted"))
          .build(),
      )

      assertTrue(NanoflowWidgetUninstallRecovery.resumeIfNeeded(context))

      val legacy = WorkManager.getInstance(context)
        .getWorkInfosForUniqueWork(NanoflowWidgetUninstallWorker.LEGACY_UNIQUE_WORK_NAME)
        .get(5, TimeUnit.SECONDS)
      assertEquals(1, legacy.count { it.state == WorkInfo.State.CANCELLED })
      assertEquals(1, infos(context).count { it.state == WorkInfo.State.ENQUEUED })
    }

  @Test
  fun `a batch that leaves open intents signals continuation instead of success`() =
    withWorkManager { context ->
      val outbox = NanoflowWidgetUninstallOutbox(context)
      val secure = context.getSharedPreferences(
        "uninstall-scheduling-${System.nanoTime()}",
        Context.MODE_PRIVATE,
      )
      val vault = NanoflowWidgetUninstallVault(context, secure)
      (1..9).forEach { index ->
        val pending = intent(host = 600 + index)
        outbox.put(pending)
        vault.put(
          pending.operationId,
          NanoflowWidgetUninstallCredential("token", "secret", pending.apiOrigin),
        )
      }

      val outcome = NanoflowWidgetUninstallDrain.run(
        context = context,
        store = NanoflowWidgetStore(context, secure),
        outbox = outbox,
        remote = NanoflowWidgetUninstallRemote { _, _ -> NanoflowWidgetUninstallRemoteResult.Uninstalled },
        vault = vault,
        isInstalled = { false },
        maxIntents = 8,
      )

      assertEquals(NanoflowWidgetUninstallDrainOutcome.Retryable, outcome)
      assertEquals(1, outbox.read().size)
      assertEquals(0, outbox.read().single().attemptCount)
    }

  @Test
  fun `startup recovery keeps terminal evidence but never re-arms it`() = withWorkManager { context ->
    val outbox = NanoflowWidgetUninstallOutbox(context)
    val settled = intent(host = 403)
    outbox.put(settled)
    outbox.claim(settled.operationId)
    outbox.markTerminal(settled.operationId, "BINDING_GENERATION_MISMATCH", 409)

    NanoflowWidgetUninstallRecovery.resumeIfNeeded(context)

    assertTrue(infos(context).isEmpty())
    assertEquals(listOf("BINDING_GENERATION_MISMATCH"), outbox.readTerminalEvidence().map { it.code })
  }

  @Test
  fun `recovery arms a persisted intent when no work exists`() = withWorkManager { context ->
    NanoflowWidgetUninstallOutbox(context).put(intent(host = 504))

    assertTrue(NanoflowWidgetUninstallRecovery.resumeIfNeeded(context))

    val queued = infos(context).single()
    assertEquals(WorkInfo.State.ENQUEUED, queued.state)
    assertEquals(NetworkType.CONNECTED, queued.constraints.requiredNetworkType)
    assertEquals(504, NanoflowWidgetUninstallOutbox(context).read().single().appWidgetId)
  }

  @Test
  fun `keep recovery and a later capture append to one chain`() = withWorkManager { context ->
    val outbox = NanoflowWidgetUninstallOutbox(context)
    assertTrue(outbox.put(intent(host = 404)))
    assertTrue(NanoflowWidgetUninstallRecovery.resumeIfNeeded(context))

    assertTrue(outbox.put(intent(host = 405)))
    NanoflowWidgetUninstallWorker.enqueue(context)

    assertEquals(2, infos(context).size)
    assertEquals(setOf(404, 405), outbox.read().map { it.appWidgetId }.toSet())
  }

  @Test
  fun `keep recovery does not append after capture appends to a queued chain`() = withWorkManager { context ->
    val outbox = NanoflowWidgetUninstallOutbox(context)
    assertTrue(outbox.put(intent(host = 406)))
    NanoflowWidgetUninstallWorker.enqueue(context)
    assertTrue(outbox.put(intent(host = 407)))
    NanoflowWidgetUninstallWorker.enqueue(context)

    repeat(3) { NanoflowWidgetUninstallWorker.recoverDurably(context) }

    assertEquals(2, infos(context).size)
    assertEquals(setOf(406, 407), outbox.read().map { it.appWidgetId }.toSet())
  }

  @Test
  fun `recovery never appends to an offline-blocked chain`() = withWorkManager { context ->
    NanoflowWidgetUninstallWorker.enqueue(context)

    repeat(3) { NanoflowWidgetUninstallWorker.recoverDurably(context) }

    val work = infos(context)
    assertEquals(1, work.size)
    assertEquals(NetworkType.CONNECTED, work.single().constraints.requiredNetworkType)
  }

  @Test
  fun `recovery re-arms once the queued chain has settled`() = withWorkManager { context ->
    NanoflowWidgetUninstallWorker.enqueue(context)
    WorkManager.getInstance(context)
      .cancelUniqueWork(NanoflowWidgetUninstallWorker.UNIQUE_WORK_NAME)
      .result
      .get(5, TimeUnit.SECONDS)

    NanoflowWidgetUninstallWorker.recoverDurably(context)

    assertEquals(1, infos(context).count { it.state == WorkInfo.State.ENQUEUED })
  }
}