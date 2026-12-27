package app.nanoflow.host

import android.content.Context
import android.content.SharedPreferences
import androidx.datastore.preferences.core.edit
import androidx.test.core.app.ApplicationProvider
import androidx.work.Configuration
import androidx.work.CoroutineWorker
import androidx.work.ExistingWorkPolicy
import androidx.work.ListenableWorker
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.WorkInfo
import androidx.work.WorkManager
import androidx.work.WorkerFactory
import androidx.work.WorkerParameters
import androidx.work.testing.SynchronousExecutor
import androidx.work.testing.WorkManagerTestInitHelper
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.flow.flow
import kotlinx.coroutines.runBlocking
import org.junit.After
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertIs
import kotlin.test.assertNotNull
import kotlin.test.assertTrue

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class NanoflowWidgetOfflineClosureTest {
  private val context: Context = ApplicationProvider.getApplicationContext()
  private var workManagerInitialized = false

  @After
  fun closeWorkManager() {
    if (workManagerInitialized) {
      WorkManagerTestInitHelper.closeWorkDatabase()
      workManagerInitialized = false
    }
  }

  @Test
  fun `cross-device focus hint closes a stale wait menu`() = runBlocking {
    withBoundStore("offline-closure-hint", "device-offline-hint", 18, 9301) { _, store, _, appWidgetId ->
      seedSummary(store, appWidgetId, focusSummary("task-a"))
      store.persistFocusWaitMenuOpen(appWidgetId, true)
      val first = focusHint(
        active = true,
        sessionId = "session-a",
        revisionMicros = 100,
        eventId = "event-a",
        deviceId = "device-offline-hint",
        bindingGeneration = 18,
      )
      assertEquals(NanoflowWidgetFocusHintDecision.APPLIED, store.persistPendingFocusActiveHint(appWidgetId, first))
      store.persistFocusWaitMenuOpen(appWidgetId, true)

      val switched = first.copy(
        sessionId = "session-b",
        revisionMicros = 101,
        eventId = "event-b",
      )
      assertEquals(NanoflowWidgetFocusHintDecision.APPLIED, store.persistPendingFocusActiveHint(appWidgetId, switched))

      assertFalse(
        store.readFocusWaitMenuOpen(appWidgetId),
        "a focus session switch must not leave the old wait menu open",
      )
    }
  }

  @Test
  fun `authoritative focus switch closes a stale wait menu`() = runBlocking {
    withBoundStore("offline-closure-refresh-focus", "device-offline-refresh-focus", 20, 9303) {
      _, store, _, appWidgetId ->
      seedSummary(store, appWidgetId, focusSummary("task-a"))
      store.persistFocusWaitMenuOpen(appWidgetId, true)

      seedSummary(store, appWidgetId, focusSummary("task-b"))

      assertFalse(store.readFocusWaitMenuOpen(appWidgetId))
    }
  }

  @Test
  fun `device rebind clears a stale wait menu`() = runBlocking {
    withBoundStore("offline-closure-rebind", "device-offline-old", 22, 9305) { _, store, _, appWidgetId ->
      seedSummary(store, appWidgetId, focusSummary("task-a"))
      store.persistFocusWaitMenuOpen(appWidgetId, true)

      store.seedWidgetBinding(
        WidgetBootstrapPayload(
          widgetToken = "widget-token-device-offline-new",
          installationId = "installation-device-offline-new",
          deviceId = "device-offline-new",
          supabaseUrl = testWidgetSupabaseUrl(),
          bindingGeneration = 23,
          expiresAt = "2035-01-01T00:00:00Z",
          bootstrapNonce = "nonce-device-offline-new",
          instanceId = "instance-device-offline-new",
          hostInstanceId = appWidgetId.toString(),
        ),
        acceptedPushToken = null,
      )

      assertFalse(store.readFocusWaitMenuOpen(appWidgetId))
    }
  }

  @Test
  fun `transport fallback still renders but reports WorkManager retry`() = runBlocking {
    withBoundStore("offline-closure-transport", "device-offline-transport", 21, 9304) {
      context, store, securePreferences, appWidgetId ->
      assertTrue(
        securePreferences.edit().putString("binding.supabaseUrl", "https://foreign.invalid").commit(),
      )
      seedSummary(store, appWidgetId, focusSummary("task-a"), sourceState = "cloud-confirmed", trustState = "verified")
      val repository = NanoflowWidgetRepository(context, store)
      var rendered = false

      val outcome = NanoflowWidgetRefreshOrchestrator(
        refresh = { flow { repository.refreshWidget(appWidgetId)?.let { emit(it) } } },
        render = {
          rendered = true
          true
        },
        ensureToken = {},
        reportFailure = { _, _ -> },
      ).run()

      assertTrue(rendered, "the cached fallback should still be rendered immediately")
      assertEquals(NanoflowWidgetRefreshOutcome.RETRY, outcome)
      assertIs<ListenableWorker.Result.Retry>(
        NanoflowWidgetBootstrapSweepState().complete(outcome),
      )
    }
  }

  @Test
  fun `retrying old focus revision does not block a newer revision`() {
    val configuration = Configuration.Builder()
      .setExecutor(SynchronousExecutor())
      .setTaskExecutor(SynchronousExecutor())
      .setWorkerFactory(RetryingFocusHintWorkerFactory())
      .build()
    WorkManagerTestInitHelper.initializeTestWorkManager(context, configuration)
    workManagerInitialized = true
    val workManager = WorkManager.getInstance(context)
    val oldRequest = OneTimeWorkRequestBuilder<NanoflowWidgetFocusHintWorker>().build()
    workManager.beginUniqueWork(
      "nanoflow-widget-focus-hints",
      ExistingWorkPolicy.KEEP,
      oldRequest,
    ).enqueue()
    val oldInfo = awaitWorkInfo(workManager, oldRequest.id) {
      it.state == WorkInfo.State.ENQUEUED && it.runAttemptCount >= 1
    }
    assertEquals(WorkInfo.State.ENQUEUED, oldInfo.state)

    assertTrue(
      NanoflowWidgetFocusHintWorker.enqueueIfComplete(
        context,
        focusHintPayload(revision = "301", eventId = "event-new"),
      ),
    )

    val newer = awaitNewestFocusHintWork(workManager, oldRequest.id)
    assertTrue(
      newer.state != WorkInfo.State.BLOCKED,
      "new revision ${newer.id} was blocked by retrying old revision ${oldRequest.id}",
    )
    assertTrue(newer.state in setOf(WorkInfo.State.ENQUEUED, WorkInfo.State.RUNNING, WorkInfo.State.SUCCEEDED))
  }

  private suspend fun withBoundStore(
    name: String,
    deviceId: String,
    generation: Int,
    appWidgetId: Int,
    run: suspend (Context, NanoflowWidgetStore, SharedPreferences, Int) -> Unit,
  ) {
    val securePreferences = context.getSharedPreferences("offline-closure-$name", Context.MODE_PRIVATE)
    context.widgetDataStore.edit { it.clear() }
    securePreferences.edit().clear().commit()
    val store = NanoflowWidgetStore(context, securePreferences)
    store.seedWidgetBinding(
      WidgetBootstrapPayload(
        widgetToken = "widget-token-$deviceId",
        installationId = "installation-$deviceId",
        deviceId = deviceId,
        supabaseUrl = testWidgetSupabaseUrl(),
        bindingGeneration = generation,
        expiresAt = "2035-01-01T00:00:00Z",
        bootstrapNonce = "nonce-$deviceId",
        instanceId = "instance-$deviceId",
        hostInstanceId = appWidgetId.toString(),
      ),
      acceptedPushToken = null,
    )
    try {
      run(context, store, securePreferences, appWidgetId)
    } finally {
      store.clearBindingState()
      context.widgetDataStore.edit { it.clear() }
      securePreferences.edit().clear().commit()
    }
  }

  @Test
  fun `summary refresh keeps the wait picker open only for the same front task`() = runBlocking {
    withBoundStore("wait-menu-refresh", "device-wait-refresh", 7, 391) { _, store, _, id ->
      val first = focusSummary("task-a").copy(focusSessionId = "session-a")
      seedSummary(store, id, first)
      store.persistFocusWaitMenuOpen(id, true)
      seedSummary(store, id, first.copy(focusSessionUpdatedAt = "2026-12-25T19:20:00Z"))
      assertTrue(store.readFocusWaitMenuOpen(id))
      seedSummary(store, id, first.copy(taskId = "task-b"))
      assertFalse(store.readFocusWaitMenuOpen(id))
    }
  }

  private suspend fun seedSummary(
    store: NanoflowWidgetStore,
    appWidgetId: Int,
    focus: WidgetFocusSummary,
    sourceState: String = "cloud-confirmed",
    trustState: String = "verified",
  ) {
    val start = store.beginAuthoritativeRefresh(appWidgetId)
    assertNotNull(
      store.commitAuthoritativeRefresh(
        start.ticket,
        NanoflowWidgetAuthoritativeRefreshCommit(
          summary = WidgetSummaryResponse(
            sourceState = sourceState,
            trustState = trustState,
            focus = focus,
          ),
        ),
      ),
    )
  }

  private fun focusSummary(
    taskId: String?,
    remainingMinutes: Int? = null,
  ) = WidgetFocusSummary(
    active = taskId != null,
    taskId = taskId,
    projectId = "project-a",
    title = taskId?.let { "Task $it" },
    remainingMinutes = remainingMinutes,
    valid = taskId != null,
  )

  private fun focusHint(
    active: Boolean,
    sessionId: String,
    revisionMicros: Long,
    eventId: String,
    deviceId: String,
    bindingGeneration: Int,
  ) = NanoflowWidgetFocusHint(
    active = active,
    sessionId = sessionId,
    revisionMicros = revisionMicros,
    eventId = eventId,
    deviceId = deviceId,
    bindingGeneration = bindingGeneration,
  )

  private fun focusHintPayload(revision: String, eventId: String) = mapOf(
    "focusActiveHint" to "true",
    "focusSessionHint" to "session-new",
    "focusRevisionMicrosHint" to revision,
    "focusEventIdHint" to eventId,
    "focusDeviceIdHint" to "device-a",
    "focusBindingGenerationHint" to "7",
  )

  private fun awaitWorkInfo(
    workManager: WorkManager,
    workId: java.util.UUID,
    predicate: (WorkInfo) -> Boolean,
  ): WorkInfo {
    val deadline = System.currentTimeMillis() + 5_000L
    var current = workManager.getWorkInfoById(workId).get(5, TimeUnit.SECONDS)
    while (current != null && !predicate(current) && System.currentTimeMillis() < deadline) {
      Thread.sleep(25L)
      current = workManager.getWorkInfoById(workId).get(5, TimeUnit.SECONDS)
    }
    return assertNotNull(current)
  }

  private fun awaitNewestFocusHintWork(workManager: WorkManager, oldId: java.util.UUID): WorkInfo {
    val deadline = System.currentTimeMillis() + 5_000L
    var newer: WorkInfo? = null
    while (newer == null && System.currentTimeMillis() < deadline) {
      newer = workManager
        .getWorkInfosByTag(NanoflowWidgetFocusHintWorker::class.java.name)
        .get(5, TimeUnit.SECONDS)
        .firstOrNull { it.id != oldId }
      if (newer == null) Thread.sleep(25L)
    }
    return assertNotNull(newer)
  }

  private class RetryingFocusHintWorker(
    appContext: Context,
    params: WorkerParameters,
  ) : CoroutineWorker(appContext, params) {
    override suspend fun doWork(): Result = Result.retry()
  }

  private class RetryingFocusHintWorkerFactory : WorkerFactory() {
    override fun createWorker(
      appContext: Context,
      workerClassName: String,
      workerParameters: WorkerParameters,
    ): ListenableWorker? =
      if (workerClassName == NanoflowWidgetFocusHintWorker::class.java.name) {
        RetryingFocusHintWorker(appContext, workerParameters)
      } else {
        null
      }
  }
}
