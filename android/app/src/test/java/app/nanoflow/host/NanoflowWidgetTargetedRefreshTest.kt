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
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.withTimeout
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
    WorkManagerTestInitHelper.initializeTestWorkManager(
      context, configuration, WorkManagerTestInitHelper.ExecutorsMode.PRESERVE_EXECUTORS,
    )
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
      for (transient in listOf(
        cacheOnly.copy(code = "RATE_LIMITED"),
        cacheOnly.copy(code = "WIDGET_TEMPORARILY_UNAVAILABLE"),
        summary.copy(code = "WIDGET_REFRESH_DISABLED", trustState = "provisional"),
      )) {
        val transientTicket = store.beginAuthoritativeRefresh(392).ticket
        checkNotNull(store.commitAuthoritativeRefresh(transientTicket, NanoflowWidgetAuthoritativeRefreshCommit(transient)))
        assertEquals(listOf(392), store.focusActionRefreshOrder(scope, 395, sessionId, deadline).toList())
      }
      assertFalse(NanoflowWidgetFocusWaitRefresh.hasDeadline(summary.copy(trustState = "auth-required"), deadline))
      assertFalse(NanoflowWidgetFocusWaitRefresh.hasDeadline(cacheOnly.copy(code = "BINDING_REVOKED"), deadline))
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
      val nextAt = dueAt.plusSeconds(90)
      val dueSummary = summary.copy(
        commandCenter = WidgetCommandCenterSummary(),
        dock = WidgetDockSummary(items = listOf(
          WidgetDockItem(taskId = "due-task", valid = true, waitMinutes = 5, waitEndAt = dueAt.toString()),
          WidgetDockItem(taskId = "next-task", valid = true, waitMinutes = 10, waitEndAt = nextAt.toString()),
        )),
      )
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
      val nextName = NanoflowWidgetFocusWaitRefresh.workName(sessionId, nextAt.toEpochMilli())
      assertTrue(work.getWorkInfosForUniqueWork(nextName).get(5, TimeUnit.SECONDS).isEmpty())
      assertEquals("刚刚", repository.buildRenderModel(392).syncBadgeLabel)
      assertTrue(checkNotNull(repository.refreshWidget(392, expired)).retryRequired)
      assertEquals(1, work.getWorkInfosForUniqueWork(nextName).get(5, TimeUnit.SECONDS).size)
      val offlineModel = repository.buildRenderModel(392)
      assertEquals(context.getString(R.string.nanoflow_widget_badge_cached), offlineModel.syncBadgeLabel)
      val tasks = offlineModel.tasks.associateBy { it.taskId }
      assertEquals(5, tasks["due-task"]?.waitMinutes)
      assertTrue(checkNotNull(tasks["due-task"]).waitExpired)
      assertFalse(checkNotNull(tasks["next-task"]).waitExpired)
      assertTrue(checkNotNull(repository.refreshWidget(392, expired.copy(atMs = expired.atMs - 1))).retryRequired)
      assertEquals(listOf(1, 1), rendersWhenTransportStarts, ShadowLog.getLogsForTag("NanoFlowWidget")
        .filter { it.msg.contains("deadline") }.joinToString { it.msg })
    } finally {
      store.clearBindingState()
      secure.edit().clear().commit()
    }
  }

  @Test
  fun `focus hint only fences a matching explicit Focus selection`() = runBlocking {
    val secure = context.getSharedPreferences("targeted-refresh-secure", Context.MODE_PRIVATE)
    val store = NanoflowWidgetStore(context, secure)
    val matchingId = 401
    val otherSelectionId = 402
    try {
      store.seedWidgetBinding(
        WidgetBootstrapPayload(
          widgetToken = "focus-hint-token",
          installationId = "focus-hint-installation",
          deviceId = "focus-hint-device",
          supabaseUrl = testWidgetSupabaseUrl(),
          bindingGeneration = 17,
          expiresAt = "2035-01-01T00:00:00Z",
          bootstrapNonce = "focus-hint-nonce",
          instanceId = "instance-$matchingId",
          hostInstanceId = matchingId.toString(),
        ),
        acceptedPushToken = null,
      )
      val mirror = checkNotNull(store.readBindingMirror(context.widgetDataStore.data.first()))
      val hintedSession = "11111111-1111-4111-8111-111111111111"
      val selectedOtherSession = "22222222-2222-4222-8222-222222222222"
      context.widgetDataStore.edit { prefs ->
        prefs[instanceIdKey(matchingId)] = "instance-$matchingId"
        prefs[instanceIdKey(otherSelectionId)] = "instance-$otherSelectionId"
        prefs[widgetFocusSelectionKey(matchingId)] = Json.encodeToString(
          WidgetFocusSelection.serializer(),
          WidgetFocusSelection(mirror.epoch, "instance-$matchingId", hintedSession),
        )
        prefs[widgetFocusSelectionKey(otherSelectionId)] = Json.encodeToString(
          WidgetFocusSelection.serializer(),
          WidgetFocusSelection(mirror.epoch, "instance-$otherSelectionId", selectedOtherSession),
        )
      }
      val matchingTicket = store.beginAuthoritativeRefresh(matchingId).ticket
      val otherSelectionTicket = store.beginAuthoritativeRefresh(otherSelectionId).ticket
      val hint = NanoflowWidgetFocusHint(
        active = true,
        sessionId = hintedSession,
        revisionMicros = 100,
        eventId = "focus-hint-explicit-selection",
        deviceId = "focus-hint-device",
        bindingGeneration = 17,
      )

      assertEquals(
        NanoflowWidgetFocusHintDecision.APPLIED,
        store.persistPendingFocusActiveHint(matchingId, hint),
      )
      assertEquals(
        NanoflowWidgetFocusHintDecision.IGNORED,
        store.persistPendingFocusActiveHint(otherSelectionId, hint),
      )
      assertNull(
        store.commitAuthoritativeRefresh(
          matchingTicket,
          NanoflowWidgetAuthoritativeRefreshCommit(WidgetSummaryResponse()),
        ),
      )
      assertTrue(
        store.commitAuthoritativeRefresh(
          otherSelectionTicket,
          NanoflowWidgetAuthoritativeRefreshCommit(WidgetSummaryResponse()),
        ) != null,
      )
      assertTrue(
        store.focusActionRefreshOrder(intArrayOf(otherSelectionId), -1, hintedSession).isEmpty(),
        "the hinted session sweep must not be expected to replace the fenced selection refresh",
      )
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
  fun `recovery reconciles a replacement marker during the same scan`() = runBlocking {
    val appWidgetId = 330
    val generation = 8
    val epoch = 42L
    context.widgetDataStore.edit { prefs ->
      prefs[internalBindingMirrorPhaseKey] = NanoflowWidgetBindingMirrorPhase.ACTIVE.name
      prefs[internalBindingMirrorGenerationKey] = generation
      prefs[internalBindingMirrorEpochKey] = epoch
      writePendingBootstrapRefresh(prefs, appWidgetId, generation)
    }
    val pending = NanoflowWidgetPendingBootstrapRefreshStore(context)
    val settlements = NanoflowWidgetTargetSettlementStore(context)
    val original = requireNotNull(pending.readCurrent(appWidgetId))
    val visited = mutableListOf<NanoflowWidgetPendingBootstrapRefresh>()
    val enqueued = mutableListOf<NanoflowWidgetPendingBootstrapRefresh>()
    val newWorkId = UUID.randomUUID()
    val oldWorkId = UUID.randomUUID()
    val authoritative = NanoflowWidgetTargetSettlementQuality.AUTHORITATIVE
    settlements.record(appWidgetId, generation, oldWorkId, authoritative, epoch, requireNotNull(original.rawMarker))

    reconcilePendingBootstrapMarker(
      initial = original,
      readCurrent = { pending.readCurrent(appWidgetId) },
      decide = { marker ->
        visited += marker
        if (marker == original) {
          assertEquals(oldWorkId, settlements.authoritativeWorkFor(marker))
        } else {
          assertEquals(newWorkId, settlements.authoritativeWorkFor(marker))
        }
        PendingBootstrapRefreshRecovery.ClearMarker
      },
      clear = { marker ->
        if (marker == original) {
          // Simulate the callback landing after the final read but before the compare-and-clear.
          context.widgetDataStore.edit { writePendingBootstrapRefresh(it, appWidgetId, generation) }
          val replacement = requireNotNull(pending.readCurrent(appWidgetId))
          settlements.record(appWidgetId, generation, newWorkId, authoritative, epoch, requireNotNull(replacement.rawMarker))
          assertNull(settlements.authoritativeWorkFor(original))
        }
        pending.clear(marker)
      },
      enqueue = { enqueued += it },
    )

    assertEquals(2, visited.size)
    assertEquals(epoch, visited[1].bindingEpoch)
    assertTrue(visited[1].rawMarker != original.rawMarker)
    assertTrue(enqueued.isEmpty())
    assertNull(pending.readCurrent(appWidgetId))
    assertTrue(settlements.isAuthoritativeSettled(appWidgetId, newWorkId))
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
  fun `new binding epoch can refresh while the old chain is pending`() {
    val oldWork = requireNotNull(
      NanoflowWidgetTargetedRefresh.enqueueAcceptedBootstrapRefresh(context, 330, 8, 41L),
    )
    val newWork = requireNotNull(
      NanoflowWidgetTargetedRefresh.enqueueAcceptedBootstrapRefresh(context, 330, 8, 42L),
    )
    val manager = WorkManager.getInstance(context)
    val oldChain = manager.getWorkInfosForUniqueWork(NanoflowWidgetTargetedRefresh.targetWorkName(330, 8, 41L))
      .get(5, TimeUnit.SECONDS)
    val newChain = manager.getWorkInfosForUniqueWork(NanoflowWidgetTargetedRefresh.targetWorkName(330, 8, 42L))
      .get(5, TimeUnit.SECONDS)
    assertEquals(oldWork, oldChain.single().id)
    assertEquals(newWork, newChain.single().id)
    assertTrue(oldChain.single().state in setOf(WorkInfo.State.ENQUEUED, WorkInfo.State.RUNNING))
    assertTrue(newChain.single().state in setOf(WorkInfo.State.ENQUEUED, WorkInfo.State.RUNNING))
  }

  @Test
  fun `new binding refresh executes while the previous refresh awaits its response`() = runBlocking {
    fun input(epoch: Long?) = Data.Builder()
      .putInt(NanoflowWidgetTargetedRefresh.TARGET_APP_WIDGET_ID_KEY, 330)
      .putInt(NanoflowWidgetTargetedRefresh.PENDING_REFRESH_GENERATION_KEY, 8)
      .apply { epoch?.let { putLong(NanoflowWidgetTargetedRefresh.PENDING_REFRESH_EPOCH_KEY, it) } }
      .build()

    val previousStarted = CompletableDeferred<Unit>()
    val previousResponse = CompletableDeferred<Unit>()
    val previous = async {
      NanoflowWidgetRefreshExecution.run(input(null), "bootstrap-callback-target") {
        previousStarted.complete(Unit)
        previousResponse.await()
      }
    }
    try {
      previousStarted.await()
      val current = withTimeout(1_000L) {
        NanoflowWidgetRefreshExecution.run(input(42L), "bootstrap-callback-target") {
          "current summary"
        }
      }
      assertEquals("current summary", current)
      assertFalse(previous.isCompleted)
    } finally {
      previousResponse.complete(Unit)
      previous.await()
    }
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
  fun `manual and unlock refresh restore missing replay work in their respective scopes`() = runBlocking {
    val widgetId = 329
    val ownerDeviceId = "manual-replay-device"
    val generation = 8
    val store = NanoflowWidgetStore(context, context.getSharedPreferences("targeted-refresh-secure", Context.MODE_PRIVATE))
    store.seedWidgetBinding(
      WidgetBootstrapPayload(
        widgetToken = "synthetic-token", installationId = "synthetic-installation", deviceId = ownerDeviceId,
        supabaseUrl = testWidgetSupabaseUrl(), bindingGeneration = generation, expiresAt = "2099-01-01T00:00:00Z",
        bootstrapNonce = "synthetic-nonce", instanceId = "synthetic-instance", hostInstanceId = "$widgetId",
      ),
      acceptedPushToken = null,
    )
    val manager = AppWidgetManager.getInstance(context)
    org.robolectric.Shadows.shadowOf(manager).bindAppWidgetId(
      widgetId, android.content.ComponentName(context, NanoflowWidgetReceiver::class.java),
    )
    val now = System.currentTimeMillis()
    val action = NanoflowWidgetReplayEvent(
      eventId = "manual-gate-current", operationId = "manual-gate-operation", kind = "gate-action",
      appWidgetId = widgetId, gateAction = NanoflowWidgetActionFactory.GATE_ACTION_READ, entryId = "gate-entry",
      ownerDeviceId = ownerDeviceId, bindingGeneration = generation, appWidgetInstanceId = "synthetic-instance",
      createdAtMs = now, updatedAtMs = now,
    )
    val sibling = action.copy(eventId = "manual-gate-sibling", operationId = "sibling-gate-operation", appWidgetId = widgetId + 1)
    val finished = action.copy(eventId = "manual-gate-complete", operationId = "finished-gate-operation", status = "finished")
    listOf(action, sibling, finished).forEach { store.persistDurableReplayEvent(it) }
    val repository = NanoflowWidgetRepository(context, store, summaryTransport = { _, _, _ ->
      NanoflowWidgetRepository.HttpResponse(200,
        """{"sourceState":"cloud-confirmed","trustState":"verified","summaryVersion":"manual-version"}""",
      )
    })
    val input = Data.Builder().putInt(NanoflowWidgetTargetedRefresh.TARGET_APP_WIDGET_ID_KEY, widgetId).build()
    val work = WorkManager.getInstance(context)
    fun scheduled(event: NanoflowWidgetReplayEvent) = work.getWorkInfosForUniqueWork("nanoflow-gate-" + event.eventId)
      .get(5, TimeUnit.SECONDS)
    NanoflowWidgetFocusReplayWorker.storeFactoryForTest = { store }
    try {
      assertTrue(scheduled(action).isEmpty())
      val failedWake = NanoflowWidgetBootstrapSweepState()
      var rendered = 0
      NanoflowWidgetFocusReplayWorker.storeFactoryForTest = { error("Focus work could not be re-armed") }
      try {
        val outcome = failedWake.settleOrRelease {
          NanoflowWidgetTargetedRefresh.refreshFlow(input, context, manager, repository, "widget-click-refresh", failedWake)
            .collect { rendered++ }
          NanoflowWidgetRefreshOutcome.SUCCESS
        }
        assertEquals(ListenableWorker.Result.retry(), outcome)
        assertEquals(1, rendered)
        assertEquals(1, scheduled(action).size)
        val handedOff = NanoflowWidgetBootstrapSweepState()
        val handedOffOutcome = handedOff.settleOrRelease {
          NanoflowWidgetTargetedRefresh.refreshFlow(
            input, context, manager, repository, "widget-click-refresh", handedOff,
            enqueueReplayRetry = { id -> NanoflowWidgetReplayWakeWorker.enqueue(context, id) },
          ).collect { rendered++ }
          NanoflowWidgetRefreshOutcome.SUCCESS
        }
        assertEquals(ListenableWorker.Result.success(), handedOffOutcome)
        assertEquals(2, rendered)
        val wakeName = NanoflowWidgetReplayWakeWorker.uniqueWorkName(widgetId)
        val firstWake = work.getWorkInfosForUniqueWork(wakeName).get(5, TimeUnit.SECONDS).single()
        assertTrue(NanoflowWidgetReplayWakeWorker.enqueue(context, widgetId))
        val replacement = work.getWorkInfosForUniqueWork(wakeName).get(5, TimeUnit.SECONDS)
          .single { !it.state.isFinished }
        assertFalse(firstWake.id == replacement.id)
        assertEquals(androidx.work.NetworkType.CONNECTED, replacement.constraints.requiredNetworkType)
        val retryInput = Data.Builder().putAll(input).putString("reason", "widget-replay-wake-retry").build()
        ShadowLog.clear()
        val wakeWorker = androidx.work.testing.TestListenableWorkerBuilder<NanoflowWidgetReplayWakeWorker>(context)
          .setInputData(retryInput).build()
        assertEquals(ListenableWorker.Result.retry(), wakeWorker.doWork())
        assertTrue(ShadowLog.getLogsForTag("NanoFlowWidget").none { it.msg.contains("widget_refresh_started") })
        assertEquals(1, scheduled(action).size)
      } finally {
        NanoflowWidgetFocusReplayWorker.storeFactoryForTest = { store }
      }
      val timedOutWake = NanoflowWidgetBootstrapSweepState()
      val focusCancelled = CompletableDeferred<Unit>()
      NanoflowWidgetFocusReplayWorker.storeFactoryForTest = {
        try {
          awaitCancellation()
        } finally {
          focusCancelled.complete(Unit)
        }
      }
      try {
        val outcome = withTimeout(5_000L) {
          timedOutWake.settleOrRelease {
            NanoflowWidgetTargetedRefresh.refreshFlow(input, context, manager, repository, "widget-click-refresh", timedOutWake)
              .collect { rendered++ }
            NanoflowWidgetRefreshOutcome.SUCCESS
          }
        }
        assertEquals(ListenableWorker.Result.retry(), outcome)
        assertTrue(focusCancelled.isCompleted)
        assertEquals(3, rendered)
        assertEquals(1, scheduled(action).size)
      } finally {
        NanoflowWidgetFocusReplayWorker.storeFactoryForTest = { store }
      }
      repeat(2) {
        NanoflowWidgetTargetedRefresh.refreshFlow(input, context, manager, repository, "widget-click-refresh")
          .collect { }
      }
      assertEquals(1, scheduled(action).size)
      assertEquals(androidx.work.NetworkType.CONNECTED, scheduled(action).single().constraints.requiredNetworkType)
      assertTrue(scheduled(sibling).isEmpty())
      assertTrue(scheduled(finished).isEmpty())
      assertEquals(action.operationId, store.readDurableReplayEvents().single { it.eventId == action.eventId }.operationId)

      val afterInterruption = action.copy(eventId = "unlock-gate", operationId = "unlock-gate-operation")
      val focus = action.copy(
        eventId = "unlock-focus", operationId = "77777777-7777-4777-8777-777777777777", kind = "focus-action",
        gateAction = null, entryId = null, focusAction = NanoflowWidgetActionFactory.FOCUS_ACTION_WAIT_PRESET,
        taskId = "88888888-8888-4888-8888-888888888888", waitMinutes = 10,
      )
      listOf(afterInterruption, focus).forEach { store.persistDurableReplayEvent(it) }
      val focusName = NanoflowWidgetFocusReplayWorker.uniqueWorkName(ownerDeviceId, generation)
      fun scheduledFocus() = work.getWorkInfosForUniqueWork(focusName).get(5, TimeUnit.SECONDS)
      assertTrue(scheduled(afterInterruption).isEmpty())
      assertTrue(scheduledFocus().isEmpty())
      repeat(2) {
        NanoflowWidgetTargetedRefresh.refreshFlow(Data.EMPTY, context, manager, repository, "user-present").collect { }
      }
      assertEquals(1, scheduled(afterInterruption).size)
      assertEquals(androidx.work.NetworkType.CONNECTED, scheduled(afterInterruption).single().constraints.requiredNetworkType)
      assertEquals(1, scheduledFocus().size)
      assertEquals(androidx.work.NetworkType.CONNECTED, scheduledFocus().single().constraints.requiredNetworkType)
      assertTrue(scheduled(finished).isEmpty())
    } finally {
      NanoflowWidgetFocusReplayWorker.storeFactoryForTest = null
      store.clearBindingState()
    }
  }

  @Test
  fun `superseded first summary retries only while its binding still needs a summary`() = runBlocking {
    val appWidgetId = 330
    val store = NanoflowWidgetStore(context, context.getSharedPreferences("targeted-refresh-secure", Context.MODE_PRIVATE))
    store.seedWidgetBinding(
      WidgetBootstrapPayload(
        widgetToken = "synthetic-token", installationId = "synthetic-installation", deviceId = "synthetic-device",
        supabaseUrl = testWidgetSupabaseUrl(), bindingGeneration = 8, expiresAt = "2099-01-01T00:00:00Z",
        bootstrapNonce = "synthetic-nonce", instanceId = "synthetic-instance", hostInstanceId = "$appWidgetId",
      ),
      acceptedPushToken = null,
    )
    val manager = AppWidgetManager.getInstance(context)
    org.robolectric.Shadows.shadowOf(manager).bindAppWidgetId(
      appWidgetId, android.content.ComponentName(context, NanoflowWidgetReceiver::class.java),
    )
    val workId = UUID.randomUUID()
    val input = Data.Builder()
      .putInt(NanoflowWidgetTargetedRefresh.TARGET_APP_WIDGET_ID_KEY, appWidgetId)
      .putInt(NanoflowWidgetTargetedRefresh.PENDING_REFRESH_GENERATION_KEY, 8)
      .putString(NanoflowWidgetTargetedRefresh.TARGET_WORK_ID_KEY, workId.toString())
      .build()
    var clearMarker = false
    var requests = 0
    val repository = NanoflowWidgetRepository(context, store, summaryTransport = { _, _, _ ->
      requests++
      store.beginAuthoritativeRefresh(appWidgetId)
      if (clearMarker) context.widgetDataStore.edit { it.remove(pendingBootstrapRefreshKey(appWidgetId)) }
      NanoflowWidgetRepository.HttpResponse(200,
        """{"sourceState":"cloud-confirmed","trustState":"verified","summaryVersion":"first-version"}""",
      )
    })
    suspend fun refresh(workInput: Data = input): ListenableWorker.Result {
      val state = NanoflowWidgetBootstrapSweepState()
      return state.settleOrRelease {
        NanoflowWidgetTargetedRefresh.refreshFlow(workInput, context, manager, repository, "bootstrap-callback-target", state)
          .collect { error("The superseded request cannot publish a refresh ticket") }
        NanoflowWidgetRefreshOutcome.SUCCESS
      }
    }
    try {
      val current = requireNotNull(NanoflowWidgetPendingBootstrapRefreshStore(context).readCurrent(appWidgetId))
      val staleInput = Data.Builder().putAll(input)
        .putLong(NanoflowWidgetTargetedRefresh.PENDING_REFRESH_EPOCH_KEY, requireNotNull(current.bindingEpoch) + 1L)
        .build()
      assertEquals(ListenableWorker.Result.success(), refresh(staleInput))
      assertEquals(0, requests)
      assertEquals(current, NanoflowWidgetPendingBootstrapRefreshStore(context).readCurrent(appWidgetId))
      assertEquals(ListenableWorker.Result.retry(), refresh())
      assertEquals(1, NanoflowWidgetPendingBootstrapRefreshStore(context).readAll().size)
      clearMarker = true
      assertEquals(ListenableWorker.Result.success(), refresh())
    } finally {
      store.clearBindingState()
    }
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
      val initialRawMarker = requireNotNull(context.widgetDataStore.data.first()[pendingBootstrapRefreshKey(330)])
      settlementStore.record(330, 8, workId, NanoflowWidgetTargetSettlementQuality.DEGRADED, epoch, initialRawMarker)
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

      settlementStore.record(330, 8, workId, NanoflowWidgetTargetSettlementQuality.AUTHORITATIVE, epoch, initialRawMarker)
      val nextEpoch = epoch + 1
      context.widgetDataStore.edit {
        it[internalBindingMirrorEpochKey] = nextEpoch
        writePendingBootstrapRefresh(it, 330, 8)
      }
      pending.clear(firstMarker)
      val newerMarker = pending.readAll().single()
      assertEquals(nextEpoch, newerMarker.bindingEpoch)

      settlementStore.record(330, 8, workId, NanoflowWidgetTargetSettlementQuality.AUTHORITATIVE, epoch, initialRawMarker)
      assertFalse(clearCompletedPendingBootstrapRefresh(context, inputData))
      assertEquals(newerMarker, pending.readAll().single())

      val oldTicket = store.beginAuthoritativeRefresh(330).ticket
      oldTicket.completionQuality = NanoflowWidgetTargetSettlementQuality.AUTHORITATIVE
      context.widgetDataStore.edit { writePendingBootstrapRefresh(it, 330, 8) }
      NanoflowWidgetTargetedRefresh.recordTargetSettlement(context, inputData, oldTicket)
      assertFalse(clearCompletedPendingBootstrapRefresh(context, inputData), "Old render cannot settle a newer marker at the same epoch")
      assertEquals(1, pending.readAll().size)

      val retryWorkId = UUID.randomUUID()
      val newTicket = store.beginAuthoritativeRefresh(330).ticket
      newTicket.completionQuality = NanoflowWidgetTargetSettlementQuality.AUTHORITATIVE
      assertFalse(clearCompletedPendingBootstrapRefresh(context, inputData))
      val retryInput = Data.Builder().putAll(inputData)
        .putString(NanoflowWidgetTargetedRefresh.TARGET_WORK_ID_KEY, retryWorkId.toString())
        .build()
      NanoflowWidgetTargetedRefresh.recordTargetSettlement(context, retryInput, newTicket)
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
    assertTrue(source.contains("recoverPendingBootstrapRefreshesForWorker"))
    assertTrue(source.contains("context, marker.appWidgetId, marker.bindingGeneration, marker.bindingEpoch, scheduleFollowUp,"))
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
    assertTrue(worker.contains("recoverPendingBootstrapRefreshesForWorker"))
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
