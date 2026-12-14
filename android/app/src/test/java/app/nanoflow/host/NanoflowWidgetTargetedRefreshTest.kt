package app.nanoflow.host

import android.appwidget.AppWidgetManager
import android.content.Context
import androidx.datastore.preferences.core.edit
import androidx.test.core.app.ApplicationProvider
import androidx.work.Configuration
import androidx.work.ListenableWorker
import androidx.work.WorkInfo
import androidx.work.WorkManager
import androidx.work.testing.SynchronousExecutor
import androidx.work.testing.WorkManagerTestInitHelper
import java.nio.file.Files
import java.nio.file.Path
import java.util.UUID
import java.util.concurrent.Executor
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.runBlocking
import org.junit.After
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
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
      .build()
    WorkManagerTestInitHelper.initializeTestWorkManager(context, configuration)
    workManagerInitialized = true
  }

  @After
  fun tearDown() {
    if (workManagerInitialized) WorkManagerTestInitHelper.closeWorkDatabase()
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
        ),
      ),
    )

    assertEquals(PendingBootstrapRefreshRecovery.ClearMarker, decision)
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
    val states = snapshot.entries.associate { entry ->
      entry.targetedWorkId to awaitTargetedState(manager, entry.targetedWorkId)
    }
    val excluded = runBlocking {
      NanoflowWidgetTargetedRefresh.resolveBootstrapExclusions(snapshot.entries) { states[it] }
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
      NanoflowWidgetTargetedRefresh.shouldHonorBootstrapExclusion(newestState),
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
      NanoflowWidgetTargetedRefresh.resolveBootstrapExclusions(listOf(entry)) { state }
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
      NanoflowWidgetTargetedRefresh.resolveBootstrapExclusions(listOf(entry)) {
        manager.getWorkInfoById(it).get(5, TimeUnit.SECONDS)?.state
      }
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
        NanoflowWidgetTargetedRefresh.shouldHonorBootstrapExclusion(state),
        "$state must keep the exclusion",
      )
    }
    listOf(WorkInfo.State.FAILED, WorkInfo.State.CANCELLED).forEach { state ->
      assertFalse(
        NanoflowWidgetTargetedRefresh.shouldHonorBootstrapExclusion(state),
        "$state must fall back to a global refresh",
      )
    }
    assertFalse(NanoflowWidgetTargetedRefresh.shouldHonorBootstrapExclusion(null))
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
    assertFalse(source.contains("ExistingWorkPolicy.REPLACE"), "REPLACE would cancel a running pass and drop other evidence")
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
    while (!NanoflowWidgetTargetedRefresh.shouldHonorBootstrapExclusion(state) &&
      System.currentTimeMillis() < deadline
    ) {
      Thread.sleep(25L)
      state = manager.getWorkInfoById(targetedWorkId).get(5, TimeUnit.SECONDS)?.state
    }
    return state
  }

  private class HoldingExecutor : Executor {
    override fun execute(command: Runnable) = Unit
  }
}
