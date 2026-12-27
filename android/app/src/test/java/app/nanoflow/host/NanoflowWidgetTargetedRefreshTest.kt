package app.nanoflow.host

import android.appwidget.AppWidgetManager
import android.content.Context
import androidx.datastore.preferences.core.edit
import androidx.test.core.app.ApplicationProvider
import androidx.work.Configuration
import androidx.work.Data
import androidx.work.ListenableWorker
import androidx.work.WorkInfo
import androidx.work.WorkManager
import androidx.work.Worker
import androidx.work.WorkerFactory
import androidx.work.WorkerParameters
import androidx.work.testing.SynchronousExecutor
import androidx.work.testing.WorkManagerTestInitHelper
import java.nio.file.Files
import java.nio.file.Path
import java.util.UUID
import java.util.concurrent.Executor
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import org.junit.After
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.shadows.ShadowLog
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertIs
import kotlin.test.assertNull
import kotlin.test.assertTrue

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class NanoflowWidgetTargetedRefreshTest {
  private val context: Context = ApplicationProvider.getApplicationContext()
  private var workManagerInitialized = false

  private val source: String by lazy {
    val candidates = listOf(
      Path.of("src/main/java/app/nanoflow/host/NanoflowWidgetTargetedRefresh.kt"),
      Path.of("app/src/main/java/app/nanoflow/host/NanoflowWidgetTargetedRefresh.kt"),
      Path.of("android/app/src/main/java/app/nanoflow/host/NanoflowWidgetTargetedRefresh.kt"),
    )
    val sourcePath = candidates.firstOrNull(Files::exists)
      ?: error("NanoflowWidgetTargetedRefresh.kt was not found from ${Path.of("").toAbsolutePath()}")
    sourcePath.toFile().readText()
  }

  @Before
  fun setUp() {
    context.getSharedPreferences("nanoflow-widget-bootstrap-exclusions", Context.MODE_PRIVATE)
      .edit().clear().commit()
    context.getSharedPreferences("targeted-refresh-secure", Context.MODE_PRIVATE)
      .edit().clear().commit()
    runBlocking { context.widgetDataStore.edit { it.clear() } }
    val configuration = Configuration.Builder()
      .setExecutor(HoldingExecutor())
      .setTaskExecutor(SynchronousExecutor())
      .setWorkerFactory(FakeRefreshWorkerFactory())
      .build()
    WorkManagerTestInitHelper.initializeTestWorkManager(context, configuration)
    workManagerInitialized = true
  }

  @After
  fun tearDown() {
    if (workManagerInitialized) WorkManagerTestInitHelper.closeWorkDatabase()
  }

  @Test
  fun `sweep order prioritizes only installed Focus selections for the current instance and epoch`() = runBlocking {
    val secure = context.getSharedPreferences("targeted-refresh-secure", Context.MODE_PRIVATE)
    val store = NanoflowWidgetStore(context, secure)
    val installed = intArrayOf(326, 327, 328, 329, 390, 391, 392, 394)
    assertEquals(installed.toList(), store.focusFirstRefreshOrder(installed).toList())
    try {
      store.seedWidgetBinding(
        WidgetBootstrapPayload(
          widgetToken = "periodic-test-token",
          installationId = "periodic-test-installation",
          deviceId = "periodic-test-device",
          supabaseUrl = testWidgetSupabaseUrl(),
          bindingGeneration = 8,
          expiresAt = "2035-01-01T00:00:00Z",
          bootstrapNonce = "periodic-test-nonce",
          instanceId = "instance-391",
          hostInstanceId = "391",
        ),
        acceptedPushToken = null,
      )
      val mirror = store.readBindingMirror(context.widgetDataStore.data.first())!!
      val sessionId = "11111111-1111-4111-8111-111111111111"
      context.widgetDataStore.edit { prefs ->
        fun select(id: Int, epoch: Long = mirror.epoch, instance: String = "instance-$id", session: String? = sessionId) {
          prefs[instanceIdKey(id)] = "instance-$id"
          prefs[widgetFocusSelectionKey(id)] = Json.encodeToString(WidgetFocusSelection.serializer(), WidgetFocusSelection(epoch, instance, session))
        }
        select(327, epoch = mirror.epoch - 1)
        select(328, instance = "replaced-instance")
        select(329, session = null)
        select(391)
        select(392)
        select(393)
        val otherSession = "22222222-2222-4222-8222-222222222222"
        select(395, session = otherSession)
        select(396)
        prefs[awaitingRegistrationInstanceKey(396)] = "instance-396"
        select(397, session = otherSession)
        prefs[ownerRecoveryStatusKey(397)] = "test-recovery"
        prefs[legacyWidgetFocusSelectionKey(329)] = "${mirror.epoch}:instance-329:$sessionId"
        prefs[instanceIdKey(390)] = "instance-390"
        prefs[legacyWidgetFocusSelectionKey(390)] = "${mirror.epoch - 1}:instance-390:$sessionId"
        prefs[instanceIdKey(394)] = "instance-394"
        prefs[legacyWidgetFocusSelectionKey(394)] = "${mirror.epoch}:instance-394:$sessionId"
      }
      assertEquals(listOf(391, 392, 394, 326, 327, 328, 329, 390), store.focusFirstRefreshOrder(installed).toList())
      assertEquals(sessionId, store.readFocusSelection(394)?.sessionId)
      assertNull(store.readFocusSelection(329)?.sessionId)
      assertNull(store.readFocusSelection(390))
      assertEquals(
        listOf(391, 326, 327, 328, 329, 390, 392, 394, 397),
        store.focusActionRefreshOrder(installed + intArrayOf(395, 396, 397), 391, sessionId).toList(),
      )
      val deadline = java.time.Instant.parse("2035-01-01T00:05:00Z").toEpochMilli()
      val summary = WidgetSummaryResponse(
        sourceState = "cloud-confirmed",
        trustState = "verified",
        focus = WidgetFocusSummary(active = true, valid = true, focusSessionId = sessionId),
        dock = WidgetDockSummary(items = listOf(
          WidgetDockItem(taskId = "waiting-task", valid = true, waitEndAt = "2035-01-01T00:05:00Z"),
          WidgetDockItem(taskId = "second-task", valid = true, waitEndAt = "2035-01-01T00:07:00Z"),
        )),
        commandCenter = WidgetCommandCenterSummary(slots = listOf(
          WidgetCommandCenterSlot(taskId = "expired-task", valid = true, waitExpired = true, waitEndAt = "2035-01-01T00:04:00Z"),
          WidgetCommandCenterSlot(taskId = "invalid-task", valid = true, waitEndAt = "invalid"),
        )),
      )
      val waitTicket = store.beginAuthoritativeRefresh(392).ticket
      checkNotNull(store.commitAuthoritativeRefresh(waitTicket, NanoflowWidgetAuthoritativeRefreshCommit(summary)))
      val scope = installed + intArrayOf(395, 396, 397)
      assertEquals(
        listOf(392),
        store.focusActionRefreshOrder(scope, 395, sessionId, deadline).toList(),
      )
      val remainingMs = TimeUnit.MINUTES.toMillis(2)
      val now = deadline - remainingMs
      val beforeEnqueue = System.currentTimeMillis()
      NanoflowWidgetFocusWaitRefresh.schedule(context, 391, summary, now)
      NanoflowWidgetFocusWaitRefresh.schedule(context, 392, summary, now)
      val work = WorkManager.getInstance(context)
      val pending = work.getWorkInfosForUniqueWork(NanoflowWidgetFocusWaitRefresh.workName(sessionId, deadline))
        .get(5, TimeUnit.SECONDS)
      assertEquals(1, pending.size)
      assertTrue(pending.single().nextScheduleTimeMillis in
        (beforeEnqueue + remainingMs)..(System.currentTimeMillis() + remainingMs))
      val laterDeadline = deadline + TimeUnit.MINUTES.toMillis(2)
      val laterName = NanoflowWidgetFocusWaitRefresh.workName(sessionId, laterDeadline)
      assertTrue(work.getWorkInfosForUniqueWork(laterName).get(5, TimeUnit.SECONDS).isEmpty())
      NanoflowWidgetFocusWaitRefresh.schedule(context, 392, summary, deadline)
      assertEquals(1, work.getWorkInfosForUniqueWork(laterName).get(5, TimeUnit.SECONDS).size)

      val cacheOnly = summary.copy(sourceState = "cache-only")
      val cachedTicket = store.beginAuthoritativeRefresh(392).ticket
      checkNotNull(store.commitAuthoritativeRefresh(cachedTicket, NanoflowWidgetAuthoritativeRefreshCommit(cacheOnly)))
      assertEquals(listOf(392), store.focusActionRefreshOrder(scope, 395, sessionId, deadline).toList())
      val newer = summary.copy(dock = WidgetDockSummary(items = summary.dock.items.drop(1)))
      val newerTicket = store.beginAuthoritativeRefresh(392).ticket
      checkNotNull(store.commitAuthoritativeRefresh(newerTicket, NanoflowWidgetAuthoritativeRefreshCommit(newer)))
      assertTrue(store.focusActionRefreshOrder(scope, 391, sessionId, deadline).isEmpty())
      assertEquals(
        listOf(392),
        store.focusActionRefreshOrder(scope, 391, sessionId, laterDeadline).toList(),
      )
      assertEquals(listOf(326), store.focusFirstRefreshOrder(intArrayOf(326)).toList())

      val manager = AppWidgetManager.getInstance(context)
      org.robolectric.Shadows.shadowOf(manager).bindAppWidgetId(
        392, android.content.ComponentName(context, NanoflowWidgetReceiver::class.java),
      )
      manager.updateAppWidgetOptions(392, android.os.Bundle())
      val dueAt = java.time.Instant.ofEpochMilli(System.currentTimeMillis() - 1_000)
      val dueSummary = summary.copy(dock = WidgetDockSummary(items = listOf(
        WidgetDockItem(taskId = "due-task", valid = true, waitEndAt = dueAt.toString()),
      )))
      val dueTicket = store.beginAuthoritativeRefresh(392).ticket
      checkNotNull(store.commitAuthoritativeRefresh(dueTicket, NanoflowWidgetAuthoritativeRefreshCommit(dueSummary)))
      val rendersWhenTransportStarts = mutableListOf<Int>()
      val repository = NanoflowWidgetRepository(context = context, store = store, summaryTransport = { _, _, _ ->
        rendersWhenTransportStarts += ShadowLog.getLogsForTag("NanoFlowWidget").count {
          it.msg.contains("widget_focus_wait_deadline_rendered_locally")
        }
        throw java.net.SocketTimeoutException()
      })
      ShadowLog.clear()
      val expired = NanoflowWidgetFocusWaitRefresh.Deadline(sessionId, dueAt.toEpochMilli())
      assertTrue(checkNotNull(repository.refreshWidget(392, expired)).retryRequired)
      assertTrue(checkNotNull(repository.refreshWidget(392, expired.copy(atMs = expired.atMs - 1))).retryRequired)
      assertEquals(listOf(1, 1), rendersWhenTransportStarts, ShadowLog.getLogsForTag("NanoFlowWidget")
        .filter { it.msg.contains("deadline") }.joinToString { it.msg })
    } finally {
      store.clearBindingState()
      secure.edit().clear().commit()
    }
  }

  @Test
  fun `latest Focus selection replaces pending targeted work and manual refresh can coalesce`() {
    val id = 327
    val first = NanoflowWidgetTargetedRefresh.enqueueManualRefresh(context, "widget-focus-selection", id)
    first.operation.result.get(5, TimeUnit.SECONDS)
    val latest = NanoflowWidgetTargetedRefresh.enqueueManualRefresh(context, "widget-focus-selection", id)
    latest.operation.result.get(5, TimeUnit.SECONDS)
    val manual = NanoflowWidgetTargetedRefresh.enqueueManualRefresh(context, "manual-refresh", id)
    manual.operation.result.get(5, TimeUnit.SECONDS)
    val jobs = WorkManager.getInstance(context).getWorkInfosForUniqueWork("nanoflow-widget-refresh-click-$id")
      .get(5, TimeUnit.SECONDS)
    assertEquals(latest.requestId, jobs.single { !it.state.isFinished }.id)
  }

  @Test
  fun `target resolves only while the exact widget is still installed`() {
    assertEquals(
      329,
      NanoflowWidgetTargetedRefresh.resolveTargetAppWidgetId(329, intArrayOf(326, 327, 328, 329)),
    )
  }


  @Test
  fun `recovery clears a marker once its exact host is no longer installed`() = runBlocking {
    context.widgetDataStore.edit { prefs ->
      prefs[pendingBootstrapRefreshKey(330)] = "7:123"
    }
    NanoflowWidgetTargetedRefresh.recoverPendingBootstrapRefreshes(context)
    assertTrue(NanoflowWidgetPendingBootstrapRefreshStore(context).readAll().isEmpty())
  }

  @Test
  fun `old generation success cannot clear a newer pending marker`() {
    val marker = NanoflowWidgetPendingBootstrapRefresh(330, bindingGeneration = 8, requestedAtMs = 1L)
    val staleWorkId = UUID.randomUUID()

    val decision = decidePendingBootstrapRefreshRecovery(
      marker = marker,
      expectedWorkId = staleWorkId,
      evidence = listOf(
        NanoflowWidgetTargetedWorkEvidence(
          id = staleWorkId,
          state = WorkInfo.State.SUCCEEDED,
          appWidgetId = 330,
          bindingGeneration = 7,
        ),
      ),
    )

    assertEquals(PendingBootstrapRefreshRecovery.EnqueueReplacement, decision)
  }

  @Test
  fun `exact targeted work success clears the current generation marker`() {
    val marker = NanoflowWidgetPendingBootstrapRefresh(330, bindingGeneration = 8, requestedAtMs = 1L)
    val workId = UUID.randomUUID()

    val decision = decidePendingBootstrapRefreshRecovery(
      marker = marker,
      expectedWorkId = workId,
      evidence = listOf(
        NanoflowWidgetTargetedWorkEvidence(
          id = workId,
          state = WorkInfo.State.SUCCEEDED,
          appWidgetId = 330,
          bindingGeneration = 8,
          settled = true,
        ),
      ),
    )

    assertEquals(PendingBootstrapRefreshRecovery.ClearMarker, decision)
  }

  @Test
  fun `success without settlement evidence requests replacement`() {
    val marker = NanoflowWidgetPendingBootstrapRefresh(330, bindingGeneration = 8, requestedAtMs = 1L)
    val workId = UUID.randomUUID()

    val decision = decidePendingBootstrapRefreshRecovery(
      marker = marker,
      expectedWorkId = workId,
      evidence = listOf(
        NanoflowWidgetTargetedWorkEvidence(
          id = workId,
          state = WorkInfo.State.SUCCEEDED,
          appWidgetId = 330,
          bindingGeneration = 8,
          settled = false,
        ),
      ),
    )

    assertEquals(PendingBootstrapRefreshRecovery.EnqueueReplacement, decision)
  }

  @Test
  fun `current generation success remains completion evidence after exclusion cleanup`() {
    val marker = NanoflowWidgetPendingBootstrapRefresh(330, bindingGeneration = 8, requestedAtMs = 1L)

    val decision = decidePendingBootstrapRefreshRecovery(
      marker = marker,
      expectedWorkId = null,
      evidence = listOf(
        NanoflowWidgetTargetedWorkEvidence(
          id = UUID.randomUUID(),
          state = WorkInfo.State.SUCCEEDED,
          appWidgetId = 330,
          bindingGeneration = 8,
          settled = true,
        ),
      ),
    )

    assertEquals(PendingBootstrapRefreshRecovery.ClearMarker, decision)
  }

  @Test
  fun `active stale generation cannot suppress replacement for the current marker`() {
    val marker = NanoflowWidgetPendingBootstrapRefresh(330, bindingGeneration = 8, requestedAtMs = 1L)

    val decision = decidePendingBootstrapRefreshRecovery(
      marker = marker,
      expectedWorkId = null,
      evidence = listOf(
        NanoflowWidgetTargetedWorkEvidence(
          id = UUID.randomUUID(),
          state = WorkInfo.State.RUNNING,
          appWidgetId = 330,
          bindingGeneration = 7,
        ),
      ),
    )

    assertEquals(PendingBootstrapRefreshRecovery.EnqueueReplacement, decision)
  }

  @Test
  fun `removed or invalid widget ids are skipped instead of retried`() {
    assertNull(NanoflowWidgetTargetedRefresh.resolveTargetAppWidgetId(329, intArrayOf(326, 327, 328)))
    assertNull(NanoflowWidgetTargetedRefresh.resolveTargetAppWidgetId(329, IntArray(0)))
    assertNull(
      NanoflowWidgetTargetedRefresh.resolveTargetAppWidgetId(
        AppWidgetManager.INVALID_APPWIDGET_ID,
        intArrayOf(329),
      ),
    )
  }

  @Test
  fun `overlapping callbacks produce one cumulative exclusion sweep`() {
    NanoflowWidgetTargetedRefresh.enqueueAcceptedBootstrapRefresh(context, 330)
    NanoflowWidgetTargetedRefresh.enqueueAcceptedBootstrapRefresh(context, 331)

    val store = NanoflowWidgetBootstrapExclusions(context)
    val claimed = assertIs<NanoflowWidgetBootstrapClaimResult.Claimed>(store.claim(UUID.randomUUID()))
    val snapshot = claimed.claim.snapshot
    assertEquals(setOf(330, 331), snapshot.entries.map { it.appWidgetId }.toSet())
    assertEquals(2, snapshot.entries.map { it.targetedWorkId }.distinct().size)

    val manager = WorkManager.getInstance(context)
    // This test owns exclusion resolution, not worker execution. Both exact work ids are
    // represented as enqueued so the assertion does not depend on the test executor's timing.
    val states = snapshot.entries.associate { entry ->
      entry.targetedWorkId to WorkInfo.State.ENQUEUED
    }
    val excluded = runBlocking {
      NanoflowWidgetTargetedRefresh.resolveBootstrapExclusions(
        snapshot.entries,
        stateOf = { states[it] },
        settledOf = { _, _ -> true },
      )
    }

    assertEquals(setOf(330, 331), excluded, "states=$states")
    val swept = mutableListOf<Int>()
    for (widgetId in intArrayOf(330, 331, 340)) {
      if (widgetId !in excluded) swept += widgetId
    }
    assertEquals(listOf(340), swept, "one sweep must honor both exclusions")

    val followUps = manager
      .getWorkInfosByTag(NanoflowWidgetTargetedRefresh.BOOTSTRAP_FOLLOW_UP_TAG)
      .get(5, TimeUnit.SECONDS)
    assertEquals(2, followUps.size, "each callback enqueues its own debounced follow-up")
    assertTrue(followUps.all { it.initialDelayMillis == 2_000L })

    store.settle(claimed.claim)
    assertIs<NanoflowWidgetBootstrapClaimResult.NothingPending>(store.claim(UUID.randomUUID()))
  }

  @Test
  fun `same widget rebound twice keeps one newest exclusion`() {
    NanoflowWidgetTargetedRefresh.enqueueAcceptedBootstrapRefresh(context, 330, bindingGeneration = 8)
    NanoflowWidgetTargetedRefresh.enqueueAcceptedBootstrapRefresh(context, 330, bindingGeneration = 8)

    val snapshot = NanoflowWidgetBootstrapExclusions(context).snapshot()
    assertEquals(1, snapshot.entries.size)
    val entry = snapshot.entries.single()
    assertEquals(330, entry.appWidgetId)

    val manager = WorkManager.getInstance(context)
    val newest = requireNotNull(manager.getWorkInfoById(entry.targetedWorkId).get(5, TimeUnit.SECONDS))
    val newestState = newest.state
    assertTrue(newest.tags.contains("${NanoflowWidgetTargetedRefresh.TARGET_WORK_TAG_PREFIX}330"))
    assertTrue(newest.tags.contains("${NanoflowWidgetTargetedRefresh.GENERATION_TAG_PREFIX}8"))
    assertTrue(
      NanoflowWidgetTargetedRefresh.shouldHonorBootstrapExclusion(newestState, settled = true),
      "the newest appended run must stay provable, was $newestState",
    )
    assertEquals(
      2,
      manager.getWorkInfosForUniqueWork(NanoflowWidgetTargetedRefresh.targetWorkName(330))
        .get(5, TimeUnit.SECONDS).size,
      "the rebind appends a later run instead of cancelling the previous one",
    )
  }

  @Test
  fun `a cancelled exact work falls back to the sweep`() {
    NanoflowWidgetTargetedRefresh.enqueueAcceptedBootstrapRefresh(context, 330)
    val entry = NanoflowWidgetBootstrapExclusions(context).snapshot().entries.single()

    val manager = WorkManager.getInstance(context)
    manager.cancelWorkById(entry.targetedWorkId).result.get(5, TimeUnit.SECONDS)
    val state = manager.getWorkInfoById(entry.targetedWorkId).get(5, TimeUnit.SECONDS)?.state

    assertEquals(WorkInfo.State.CANCELLED, state)
    val excluded = runBlocking {
      NanoflowWidgetTargetedRefresh.resolveBootstrapExclusions(
        listOf(entry),
        stateOf = { state },
        settledOf = { _, _ -> false },
      )
    }
    assertTrue(excluded.isEmpty())
  }

  @Test
  fun `evidence whose exact work never landed is not honored`() {
    val store = NanoflowWidgetBootstrapExclusions(context)
    store.record(330, UUID.randomUUID())
    val entry = store.snapshot().entries.single()

    val manager = WorkManager.getInstance(context)
    val excluded = runBlocking {
      NanoflowWidgetTargetedRefresh.resolveBootstrapExclusions(
        listOf(entry),
        stateOf = { manager.getWorkInfoById(it).get(5, TimeUnit.SECONDS)?.state },
        settledOf = { _, _ -> false },
      )
    }
    assertTrue(excluded.isEmpty())
  }

  @Test
  fun `exclusion states are limited to provable targeted work`() {
    listOf(
      WorkInfo.State.ENQUEUED,
      WorkInfo.State.RUNNING,
      WorkInfo.State.BLOCKED,
      WorkInfo.State.SUCCEEDED,
    ).forEach { state ->
      assertTrue(
        NanoflowWidgetTargetedRefresh.shouldHonorBootstrapExclusion(state, settled = true),
        "$state must keep the exclusion",
      )
    }
    assertFalse(
      NanoflowWidgetTargetedRefresh.shouldHonorBootstrapExclusion(WorkInfo.State.SUCCEEDED, settled = false),
      "a successful WorkInfo without durable settlement must fall back to a global refresh",
    )
    listOf(WorkInfo.State.FAILED, WorkInfo.State.CANCELLED).forEach { state ->
      assertFalse(
        NanoflowWidgetTargetedRefresh.shouldHonorBootstrapExclusion(state),
        "$state must fall back to a global refresh",
      )
    }
    assertFalse(NanoflowWidgetTargetedRefresh.shouldHonorBootstrapExclusion(null))
  }

  @Test
  fun `settlement quality distinguishes authoritative and degraded fallback`() {
    assertEquals(
      NanoflowWidgetTargetSettlementQuality.AUTHORITATIVE,
      NanoflowWidgetTargetedRefresh.targetSettlementQuality(
        WidgetSummaryResponse(sourceState = "cloud-confirmed", trustState = "verified"),
      ),
    )
    assertEquals(
      NanoflowWidgetTargetSettlementQuality.DEGRADED,
      NanoflowWidgetTargetedRefresh.targetSettlementQuality(
        WidgetSummaryResponse(sourceState = "cache-only", trustState = "provisional"),
      ),
    )
    assertEquals(
      NanoflowWidgetTargetSettlementQuality.DEGRADED,
      NanoflowWidgetTargetedRefresh.targetSettlementQuality(null),
    )
  }

  @Test
  fun `degraded settlement cannot clear the pending bootstrap marker`() = runBlocking {
    val secure = context.getSharedPreferences("targeted-refresh-settlement", Context.MODE_PRIVATE)
    secure.edit().clear().commit()
    val store = NanoflowWidgetStore(context, secure)
    try {
      store.seedWidgetBinding(
        WidgetBootstrapPayload(
          widgetToken = "settlement-token",
          installationId = "settlement-installation",
          deviceId = "settlement-device",
          supabaseUrl = testWidgetSupabaseUrl(),
          bindingGeneration = 8,
          expiresAt = "2035-01-01T00:00:00Z",
          bootstrapNonce = "settlement-nonce",
          instanceId = "settlement-instance",
          hostInstanceId = "330",
        ),
        acceptedPushToken = null,
      )
      val workId = UUID.randomUUID()
      val settlementStore = NanoflowWidgetTargetSettlementStore(context)
      val epoch = requireNotNull(store.readBindingMirror(context.widgetDataStore.data.first())).epoch
      settlementStore.record(330, 8, workId, NanoflowWidgetTargetSettlementQuality.DEGRADED, epoch)
      val inputData = Data.Builder()
        .putInt(NanoflowWidgetTargetedRefresh.TARGET_APP_WIDGET_ID_KEY, 330)
        .putInt(NanoflowWidgetTargetedRefresh.PENDING_REFRESH_GENERATION_KEY, 8)
        .putString(NanoflowWidgetTargetedRefresh.TARGET_WORK_ID_KEY, workId.toString())
        .build()

      val pending = NanoflowWidgetPendingBootstrapRefreshStore(context)
      assertFalse(clearCompletedPendingBootstrapRefresh(context, inputData))
      val firstMarker = pending.readAll().single()

      context.widgetDataStore.edit {
        it[targetSettlementKey(330)] = "8:$workId:${System.currentTimeMillis()}:AUTHORITATIVE"
      }
      assertFalse(clearCompletedPendingBootstrapRefresh(context, inputData))
      assertEquals(firstMarker, pending.readAll().single())

      settlementStore.record(330, 8, workId, NanoflowWidgetTargetSettlementQuality.AUTHORITATIVE, epoch)
      val nextEpoch = epoch + 1
      context.widgetDataStore.edit {
        it[internalBindingMirrorEpochKey] = nextEpoch
        writePendingBootstrapRefresh(it, 330, 8)
      }
      pending.clear(firstMarker)
      val newerMarker = pending.readAll().single()
      assertEquals(nextEpoch, newerMarker.bindingEpoch)

      settlementStore.record(330, 8, workId, NanoflowWidgetTargetSettlementQuality.AUTHORITATIVE, epoch)
      assertFalse(clearCompletedPendingBootstrapRefresh(context, inputData))
      assertEquals(newerMarker, pending.readAll().single())

      val retryWorkId = UUID.randomUUID()
      settlementStore.record(330, 8, retryWorkId, NanoflowWidgetTargetSettlementQuality.AUTHORITATIVE, nextEpoch)
      assertFalse(clearCompletedPendingBootstrapRefresh(context, inputData))
      val retryInput = Data.Builder().putAll(inputData)
        .putString(NanoflowWidgetTargetedRefresh.TARGET_WORK_ID_KEY, retryWorkId.toString())
        .build()
      ShadowLog.clear()
      val retry = androidx.work.testing.TestListenableWorkerBuilder<NanoflowWidgetRefreshWorker>(context)
        .setRunAttemptCount(1)
        .setInputData(retryInput)
        .build()
      assertEquals(ListenableWorker.Result.success(), retry.doWork())
      assertTrue(ShadowLog.getLogsForTag("NanoFlowWidget").any {
        it.msg.contains("widget_bootstrap_refresh_reused_settlement")
      })
      assertTrue(pending.readAll().isEmpty())
      assertTrue(clearCompletedPendingBootstrapRefresh(context, retryInput))
    } finally {
      store.clearBindingState()
      secure.edit().clear().commit()
    }
  }

  @Test
  fun `targeted work stays isolated and exclusion state is claimed once`() {
    assertTrue(source.contains("nanoflow-widget-refresh-target"))
    assertTrue(source.contains("getAppWidgetIds"))
    assertTrue(source.contains("NanoflowWidgetTwaSessionRefresh.refreshIfCurrentSession"))
    assertTrue(source.contains("!inputData.keyValueMap.containsKey(TARGET_APP_WIDGET_ID_KEY)"), "invalid target work must not fall back to every widget")
    assertTrue(source.contains("emptyFlow()"), "stale ids must settle without a network pass")
    assertTrue(source.contains("private const val WORK_PREFIX = \"nanoflow-widget-refresh-target\""))
    assertTrue(source.contains("store.claim(ownerToken)"))
    assertTrue(source.contains("is NanoflowWidgetBootstrapClaimResult.NothingPending -> Unit"))
    assertTrue(source.contains("is NanoflowWidgetBootstrapClaimResult.HeldByAnother -> onBootstrapDeferred()"))
    assertTrue(source.contains("if (protocol != BOOTSTRAP_EVIDENCE_PROTOCOL_VERSION)"))
    assertFalse(source.contains("removeIfUnchanged"))
    assertTrue(source.contains("getWorkInfoById(targetedWorkId).get()"))
    assertTrue(source.contains("ClaimNotPersisted"))
    assertTrue(
      source.indexOf("onBootstrapSweep(claim)") < source.lastIndexOf("NanoflowWidgetTwaSessionRefresh.refreshIfCurrentSession"),
      "the claim must be registered before the sweep can suspend or throw",
    )
    assertTrue(source.contains("BOOTSTRAP_FOLLOW_UP_DEBOUNCE_MS"))
    assertTrue(source.contains("ExistingWorkPolicy.APPEND_OR_REPLACE"))
    assertTrue(source.contains("recoverPendingBootstrapRefreshesIfPeriodic"))
    assertTrue(source.contains("enqueueAcceptedBootstrapRefresh(context, marker.appWidgetId, marker.bindingGeneration)"))
    val bootstrapEnqueue = source.substringAfter("private fun enqueueTargeted(").substringBefore("internal fun manualRefreshPendingIntent(")
    assertTrue(bootstrapEnqueue.contains("ExistingWorkPolicy.APPEND_OR_REPLACE"))
    assertFalse(bootstrapEnqueue.contains("ExistingWorkPolicy.REPLACE"), "Bootstrap must preserve unsettled evidence")
  }

  @Test
  fun `settleOrRelease releases the claim when the run throws`() {
    val store = NanoflowWidgetBootstrapExclusions(context)
    store.record(330, UUID.randomUUID())
    val claimed = assertIs<NanoflowWidgetBootstrapClaimResult.Claimed>(store.claim(UUID.randomUUID()))
    val state = NanoflowWidgetBootstrapSweepState().apply { claim = claimed.claim }

    val result = runCatching {
      runBlocking { state.settleOrRelease { throw CancellationException("cancelled") } }
    }

    assertTrue(result.isFailure)
    assertIs<NanoflowWidgetBootstrapClaimResult.Claimed>(store.claim(UUID.randomUUID()))
  }

  @Test
  fun `settleOrRelease settles the batch on success`() {
    val store = NanoflowWidgetBootstrapExclusions(context)
    store.record(330, UUID.randomUUID())
    val claimed = assertIs<NanoflowWidgetBootstrapClaimResult.Claimed>(store.claim(UUID.randomUUID()))
    val state = NanoflowWidgetBootstrapSweepState().apply { claim = claimed.claim }

    val result = runBlocking {
      state.settleOrRelease { NanoflowWidgetRefreshOutcome.SUCCESS }
    }

    assertIs<ListenableWorker.Result.Success>(result)
    assertIs<NanoflowWidgetBootstrapClaimResult.NothingPending>(store.claim(UUID.randomUUID()))
  }

  @Test
  fun `settlement happens only for a successful non-deferred sweep`() {
    val store = NanoflowWidgetBootstrapExclusions(context)
    store.record(330, UUID.randomUUID())

    val failing = assertIs<NanoflowWidgetBootstrapClaimResult.Claimed>(store.claim(UUID.randomUUID()))
    val failingState = NanoflowWidgetBootstrapSweepState().apply { claim = failing.claim }
    assertIs<ListenableWorker.Result.Retry>(failingState.complete(NanoflowWidgetRefreshOutcome.RETRY))
    assertTrue(store.snapshot().entries.isNotEmpty(), "a retry must keep the batch")

    val deferredClaim = assertIs<NanoflowWidgetBootstrapClaimResult.Claimed>(store.claim(UUID.randomUUID()))
    val deferredState = NanoflowWidgetBootstrapSweepState().apply {
      claim = deferredClaim.claim
      deferred = true
    }
    assertIs<ListenableWorker.Result.Retry>(deferredState.complete(NanoflowWidgetRefreshOutcome.SUCCESS))
    assertTrue(store.snapshot().entries.isNotEmpty(), "a deferred worker must not settle")

    val successClaim = assertIs<NanoflowWidgetBootstrapClaimResult.Claimed>(store.claim(UUID.randomUUID()))
    val successState = NanoflowWidgetBootstrapSweepState().apply { claim = successClaim.claim }
    assertIs<ListenableWorker.Result.Success>(successState.complete(NanoflowWidgetRefreshOutcome.SUCCESS))
    assertTrue(store.snapshot().entries.isEmpty())
    assertIs<NanoflowWidgetBootstrapClaimResult.NothingPending>(store.claim(UUID.randomUUID()))

    val worker = listOf(
      Path.of("src/main/java/app/nanoflow/host/NanoflowWidgetRefreshWorker.kt"),
      Path.of("app/src/main/java/app/nanoflow/host/NanoflowWidgetRefreshWorker.kt"),
      Path.of("android/app/src/main/java/app/nanoflow/host/NanoflowWidgetRefreshWorker.kt"),
    ).firstOrNull(Files::exists)?.toFile()?.readText() ?: error("worker source missing")
    assertTrue(worker.contains("settleOrRelease { orchestrator.run() }"), "the worker must own the settlement decision")
    assertTrue(worker.contains("recoverPendingBootstrapRefreshesIfPeriodic"))
    assertTrue(worker.contains("clearCompletedPendingBootstrapRefresh(applicationContext, inputData)"))
  }
  private fun awaitTargetedState(
    manager: WorkManager,
    targetedWorkId: UUID,
  ): WorkInfo.State? {
    val deadline = System.currentTimeMillis() + 2_000L
    var state = manager.getWorkInfoById(targetedWorkId).get(5, TimeUnit.SECONDS)?.state
    while (!NanoflowWidgetTargetedRefresh.shouldHonorBootstrapExclusion(state, settled = true) &&
      System.currentTimeMillis() < deadline
    ) {
      Thread.sleep(25L)
      state = manager.getWorkInfoById(targetedWorkId).get(5, TimeUnit.SECONDS)?.state
    }
    return state
  }

  private class FakeRefreshWorker(context: Context, params: WorkerParameters) : Worker(context, params) {
    override fun doWork(): Result = Result.success()
  }

  private class FakeRefreshWorkerFactory : WorkerFactory() {
    override fun createWorker(
      appContext: Context,
      workerClassName: String,
      workerParameters: WorkerParameters,
    ): ListenableWorker? =
      if (workerClassName == NanoflowWidgetRefreshWorker::class.java.name) {
        FakeRefreshWorker(appContext, workerParameters)
      } else {
        null
      }
  }

  private class HoldingExecutor : Executor {
    override fun execute(command: Runnable) = Unit
  }
}
