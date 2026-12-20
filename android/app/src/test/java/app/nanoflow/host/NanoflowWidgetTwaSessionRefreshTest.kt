package app.nanoflow.host

import android.content.Context
import androidx.test.core.app.ApplicationProvider
import java.nio.file.Files
import java.nio.file.Path
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class NanoflowWidgetTwaSessionRefreshTest {
  private val context: Context = ApplicationProvider.getApplicationContext()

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
  fun `all burst requests share one captured dirty epoch`() {
    val expectedEpoch = NanoflowWidgetTwaSessionRefresh.currentDirtyEpoch(context)
    val requests = NanoflowWidgetTwaSessionRefresh.buildBurstRequests(
      context = context,
      reason = "twa-session-from-widget",
      sessionStartedAtMs = 1_000L,
      delaysSeconds = longArrayOf(8L, 20L),
    )

    assertEquals(2, requests.size)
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
  fun `both global sweep branches and dirty push use the session gate`() {
    val targeted = source(
      "NanoflowWidgetTargetedRefresh.kt",
      "src/main/java/app/nanoflow/host/NanoflowWidgetTargetedRefresh.kt",
      "app/src/main/java/app/nanoflow/host/NanoflowWidgetTargetedRefresh.kt",
      "android/app/src/main/java/app/nanoflow/host/NanoflowWidgetTargetedRefresh.kt",
    )
    assertEquals(2, Regex("refreshIfCurrentSession\\(inputData").findAll(targeted).count())
    assertFalse(targeted.contains("repository.refreshWidget(appWidgetId)?.let { emit(it) }"))

    val messaging = source(
      "NanoflowFirebaseMessagingService.kt",
      "src/main/java/app/nanoflow/host/NanoflowFirebaseMessagingService.kt",
      "app/src/main/java/app/nanoflow/host/NanoflowFirebaseMessagingService.kt",
      "android/app/src/main/java/app/nanoflow/host/NanoflowFirebaseMessagingService.kt",
    )
    assertTrue(
      messaging.indexOf("NanoflowWidgetTwaSessionRefresh.markDirty(applicationContext)") <
        messaging.indexOf("reason = \"widget-dirty-push\""),
      "dirty evidence must be committed before the replacement refresh is enqueued",
    )
  }

  private fun source(name: String, vararg candidates: String): String {
    val path = candidates.map(Path::of).firstOrNull(Files::exists)
      ?: error("$name was not found from ${Path.of("").toAbsolutePath()}")
    return path.toFile().readText()
  }
}
