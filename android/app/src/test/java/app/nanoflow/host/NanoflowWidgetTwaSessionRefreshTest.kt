package app.nanoflow.host

import android.content.Context
import androidx.test.core.app.ApplicationProvider
import androidx.work.Configuration
import androidx.work.WorkInfo
import androidx.work.WorkManager
import androidx.work.testing.SynchronousExecutor
import androidx.work.testing.WorkManagerTestInitHelper
import java.nio.file.Files
import java.nio.file.Path
import java.util.UUID
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.runBlocking
import org.junit.After
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertTrue

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class NanoflowWidgetTwaSessionRefreshTest {
  private val context: Context = ApplicationProvider.getApplicationContext()
  private var workManagerInitialized = false

  @After
  fun closeWorkManager() {
    if (workManagerInitialized) WorkManagerTestInitHelper.closeWorkDatabase()
  }

  @Before
  fun setUp() {
    context.getSharedPreferences("nanoflow-widget-twa-session-burst", Context.MODE_PRIVATE)
      .edit().clear().commit()
  }

  @Test
  fun `fresh cloud summary from the same session and dirty epoch skips the burst`() {
    assertTrue(
      NanoflowWidgetTwaSessionRefresh.shouldSkip(
        reason = "twa-session-from-widget-90s",
        sessionStartedAtMs = 1_000L,
        scheduledDirtyEpoch = 4L,
        currentDirtyEpoch = 4L,
        summaryUpdatedAtMs = 1_100L,
        sourceState = "cloud-confirmed",
      ),
    )
  }

  @Test
  fun `without push each probe requires a new cloud summary`() {
    fun skips(summaryUpdatedAtMs: Long, probeAtMs: Long) =
      NanoflowWidgetTwaSessionRefresh.shouldSkip(
        reason = "twa-session-from-widget-90s",
        sessionStartedAtMs = 1_000L,
        scheduledDirtyEpoch = 4L,
        currentDirtyEpoch = 4L,
        summaryUpdatedAtMs = summaryUpdatedAtMs,
        sourceState = "cloud-confirmed",
        fallbackProbeAtMs = probeAtMs,
      )

    assertFalse(skips(summaryUpdatedAtMs = 21_000L, probeAtMs = 91_000L))
    assertTrue(skips(summaryUpdatedAtMs = 91_000L, probeAtMs = 91_000L))
    assertFalse(skips(summaryUpdatedAtMs = 21_000L, probeAtMs = 0L))
  }

  @Test
  fun `registered push cannot suppress a later probe without a fresh summary`() = runBlocking {
    val appWidgetId = 424
    val securePreferences = context.getSharedPreferences("twa-fallback-bound-token-test", Context.MODE_PRIVATE)
    val store = NanoflowWidgetStore(context, securePreferences)
    val registeredToken = "registered-test-fcm"
    store.seedWidgetBinding(
      WidgetBootstrapPayload(
        widgetToken = "synthetic-widget-token",
        installationId = UUID.randomUUID().toString(),
        deviceId = UUID.randomUUID().toString(),
        supabaseUrl = testWidgetSupabaseUrl(),
        bindingGeneration = 7,
        expiresAt = "2099-01-01T00:00:00Z",
        bootstrapNonce = "",
        instanceId = UUID.randomUUID().toString(),
        hostInstanceId = appWidgetId.toString(),
      ),
      acceptedPushToken = registeredToken,
    )
    assertEquals(registeredToken, store.readRegisteredPushToken())
    assertNotNull(
      store.commitAuthoritativeRefresh(
        store.beginAuthoritativeRefresh(appWidgetId).ticket,
        NanoflowWidgetAuthoritativeRefreshCommit(
          summary = WidgetSummaryResponse(trustState = "verified", sourceState = "cloud-confirmed"),
        ),
      ),
    )
    val summaryAt = assertNotNull(store.readSummaryUpdatedAt(appWidgetId))
    val epoch = NanoflowWidgetTwaSessionRefresh.currentDirtyEpoch(context)
    val reason = "twa-session-from-widget-20s"
    var pulls = 0
    val repository = NanoflowWidgetRepository(context, store, summaryTransport = { _, _, _ ->
      pulls++
      NanoflowWidgetRepository.HttpResponse(503, "{}")
    })
    val covered = NanoflowWidgetTwaSessionRefresh.buildInput(
      reason = reason, sessionStartedAtMs = summaryAt - 1, dirtyEpoch = epoch, probeAtMs = summaryAt,
    )
    NanoflowWidgetTwaSessionRefresh.refreshIfCurrentSession(covered, context, repository, reason, appWidgetId, store)
    assertEquals(0, pulls)

    val later = NanoflowWidgetTwaSessionRefresh.buildInput(
      reason = reason, sessionStartedAtMs = summaryAt - 1, dirtyEpoch = epoch, probeAtMs = summaryAt + 1,
    )
    NanoflowWidgetTwaSessionRefresh.refreshIfCurrentSession(later, context, repository, reason, appWidgetId, store)
    assertEquals(1, pulls)
  }

  @Test
  fun `stale or non-cloud summary still refreshes`() {
    assertFalse(
      NanoflowWidgetTwaSessionRefresh.shouldSkip(
        reason = "twa-session-from-widget-90s",
        sessionStartedAtMs = 1_000L,
        scheduledDirtyEpoch = 4L,
        currentDirtyEpoch = 4L,
        summaryUpdatedAtMs = 999L,
        sourceState = "cloud-confirmed",
      ),
    )
    assertFalse(
      NanoflowWidgetTwaSessionRefresh.shouldSkip(
        reason = "twa-session-from-widget-90s",
        sessionStartedAtMs = 1_000L,
        scheduledDirtyEpoch = 4L,
        currentDirtyEpoch = 4L,
        summaryUpdatedAtMs = 1_100L,
        sourceState = "cloud-pending-local-hint",
      ),
    )
    assertFalse(
      NanoflowWidgetTwaSessionRefresh.shouldSkip(
        reason = "twa-session-from-widget-90s",
        sessionStartedAtMs = 1_000L,
        scheduledDirtyEpoch = 4L,
        currentDirtyEpoch = 4L,
        summaryUpdatedAtMs = null,
        sourceState = "cloud-confirmed",
      ),
    )
  }

  @Test
  fun `dirty push or non-session reason invalidates the skip`() {
    assertFalse(
      NanoflowWidgetTwaSessionRefresh.shouldSkip(
        reason = "twa-session-from-widget-180s",
        sessionStartedAtMs = 1_000L,
        scheduledDirtyEpoch = 4L,
        currentDirtyEpoch = 5L,
        summaryUpdatedAtMs = 1_100L,
        sourceState = "cloud-confirmed",
      ),
    )
    assertFalse(
      NanoflowWidgetTwaSessionRefresh.shouldSkip(
        reason = "periodic-refresh",
        sessionStartedAtMs = 1_000L,
        scheduledDirtyEpoch = 4L,
        currentDirtyEpoch = 4L,
        summaryUpdatedAtMs = 1_100L,
        sourceState = "cloud-confirmed",
      ),
    )
  }

  @Test
  fun `burst input carries the session start and dirty epoch`() {
    val input = NanoflowWidgetTwaSessionRefresh.buildInput(
      reason = "twa-session-from-launcher-90s",
      sessionStartedAtMs = 1_234L,
      dirtyEpoch = 7L,
    )

    assertEquals("twa-session-from-launcher-90s", input.getString("reason"))
    assertEquals(1_234L, input.getLong(NanoflowWidgetTwaSessionRefresh.TWA_SESSION_STARTED_AT_KEY, 0L))
    assertEquals(7L, input.getLong(NanoflowWidgetTwaSessionRefresh.TWA_SESSION_DIRTY_EPOCH_KEY, 0L))
  }

  @Test
  fun `burst probes are independently replaceable and use absolute delays`() {
    val source = source(
      "NanoflowWidgetTwaSessionRefresh.kt",
      "src/main/java/app/nanoflow/host/NanoflowWidgetTwaSessionRefresh.kt",
      "app/src/main/java/app/nanoflow/host/NanoflowWidgetTwaSessionRefresh.kt",
      "android/app/src/main/java/app/nanoflow/host/NanoflowWidgetTwaSessionRefresh.kt",
    )
    assertTrue(source.contains("enqueueBurstProbes(workManager, requests)"))
    assertTrue(source.contains("ExistingWorkPolicy.REPLACE"))
    assertTrue(source.contains("setInitialDelay(delaySeconds, TimeUnit.SECONDS)"))
    assertFalse(source.contains("continuation.then"))
  }

  @Test
  fun `real WorkManager persists both independently replaceable probes`() {
    val configuration = Configuration.Builder()
      .setExecutor(SynchronousExecutor())
      .setTaskExecutor(SynchronousExecutor())
      .build()
    WorkManagerTestInitHelper.initializeTestWorkManager(context, configuration)
    workManagerInitialized = true
    val workManager = WorkManager.getInstance(context)
    val requests = NanoflowWidgetTwaSessionRefresh.buildBurstRequests(
      context = context,
      reason = "twa-session-from-launcher",
      sessionStartedAtMs = 1_000L,
      delaysSeconds = longArrayOf(8L, 90L),
    )

    NanoflowWidgetTwaSessionRefresh.enqueueBurstProbes(workManager, requests)
    val workInfos = workManager
      .getWorkInfosByTag(NanoflowWidgetTwaSessionRefresh.TWA_SESSION_BURST_TAG)
      .get(5, TimeUnit.SECONDS)

    assertEquals(2, workInfos.size)
    assertEquals(setOf(WorkInfo.State.ENQUEUED), workInfos.map { it.state }.toSet())
  }

  @Test
  fun `browser session burst stays below the device summary rate budget`() {
    assertEquals(
      listOf(8L, 90L),
      NanoflowWidgetTwaSessionRefresh.TWA_SESSION_BURST_DELAYS_SECONDS.toList(),
    )
  }

  @Test
  fun `all burst requests share one captured dirty epoch`() {
    val expectedEpoch = NanoflowWidgetTwaSessionRefresh.currentDirtyEpoch(context)
    val requests = NanoflowWidgetTwaSessionRefresh.buildBurstRequests(
      context = context,
      reason = "twa-session-from-widget",
      sessionStartedAtMs = 1_000L,
      delaysSeconds = longArrayOf(8L, 20L),
      appWidgetId = 391,
    )

    assertEquals(2, requests.size)
    assertEquals(listOf(8_000L, 20_000L), requests.map { it.workSpec.initialDelay })
    assertTrue(requests.all {
      it.workSpec.input.getInt(NanoflowWidgetTargetedRefresh.TARGET_APP_WIDGET_ID_KEY, -1) == 391
    })
    assertEquals(
      listOf(9_000L, 21_000L),
      requests.map { it.workSpec.input.getLong("twaSessionProbeAtMs", -1L) },
    )
    assertEquals(
      listOf(expectedEpoch, expectedEpoch),
      requests.map { it.workSpec.input.getLong(NanoflowWidgetTwaSessionRefresh.TWA_SESSION_DIRTY_EPOCH_KEY, -1L) },
    )
    assertEquals(
      listOf("twa-session-from-widget-8s", "twa-session-from-widget-20s"),
      requests.map { it.workSpec.input.getString("reason") },
    )
  }

  @Test
  fun `dirty marker advances durably and immediately in process`() {
    val before = NanoflowWidgetTwaSessionRefresh.currentDirtyEpoch(context)
    val first = NanoflowWidgetTwaSessionRefresh.markDirty(context)
    val second = NanoflowWidgetTwaSessionRefresh.markDirty(context)

    assertTrue(first > before)
    assertTrue(second > first)
    assertEquals(second, NanoflowWidgetTwaSessionRefresh.currentDirtyEpoch(context))
  }

  @Test
  fun `targeted and global refresh branches use the session gate`() {
    val targeted = source(
      "NanoflowWidgetTargetedRefresh.kt",
      "src/main/java/app/nanoflow/host/NanoflowWidgetTargetedRefresh.kt",
      "app/src/main/java/app/nanoflow/host/NanoflowWidgetTargetedRefresh.kt",
      "android/app/src/main/java/app/nanoflow/host/NanoflowWidgetTargetedRefresh.kt",
    )
    assertEquals(3, Regex("refreshIfCurrentSession\\(inputData").findAll(targeted).count())
    assertFalse(targeted.contains("repository.refreshWidget(appWidgetId)?.let { emit(it) }"))

    val messaging = source(
      "NanoflowFirebaseMessagingService.kt",
      "src/main/java/app/nanoflow/host/NanoflowFirebaseMessagingService.kt",
      "app/src/main/java/app/nanoflow/host/NanoflowFirebaseMessagingService.kt",
      "android/app/src/main/java/app/nanoflow/host/NanoflowFirebaseMessagingService.kt",
    )
    assertTrue(
      messaging.indexOf("NanoflowWidgetTwaSessionRefresh.markDirty(applicationContext)") <
        messaging.indexOf("enqueueWidgetDirtyRefresh(applicationContext, focusSessionId)"),
      "dirty evidence must be committed before the replacement refresh is enqueued",
    )
  }

  @Test
  fun `a completed global refresh covers only probes inside its reuse window`() {
    val sessionStartedAtMs = 100_000L
    val earlyProbeAtMs = sessionStartedAtMs + 8_000L
    val lateProbeAtMs = sessionStartedAtMs + 90_000L
    val preSessionGlobalRefreshAtMs = sessionStartedAtMs - 43_000L

    assertTrue(
      NanoflowWidgetTwaSessionRefresh.shouldSkipAfterGlobalRefresh(
        probeAtMs = earlyProbeAtMs,
        lastGlobalRefreshCompletedAtMs = preSessionGlobalRefreshAtMs,
      ),
    )
    assertFalse(
      NanoflowWidgetTwaSessionRefresh.shouldSkipAfterGlobalRefresh(
        probeAtMs = lateProbeAtMs,
        lastGlobalRefreshCompletedAtMs = preSessionGlobalRefreshAtMs,
      ),
    )
    assertTrue(
      NanoflowWidgetTwaSessionRefresh.shouldSkipAfterGlobalRefresh(
        probeAtMs = lateProbeAtMs,
        lastGlobalRefreshCompletedAtMs = sessionStartedAtMs + 40_000L,
      ),
    )
    assertFalse(
      NanoflowWidgetTwaSessionRefresh.shouldSkipAfterGlobalRefresh(
        probeAtMs = lateProbeAtMs,
        lastGlobalRefreshCompletedAtMs = sessionStartedAtMs + 29_999L,
      ),
    )
    assertFalse(
      NanoflowWidgetTwaSessionRefresh.shouldSkipAfterGlobalRefresh(
        probeAtMs = 0L,
        lastGlobalRefreshCompletedAtMs = 10_000L,
      ),
    )
  }

  private fun source(name: String, vararg candidates: String): String {
    val path = candidates.map(Path::of).firstOrNull(Files::exists)
      ?: error("$name was not found from ${Path.of("").toAbsolutePath()}")
    return path.toFile().readText()
  }
}
