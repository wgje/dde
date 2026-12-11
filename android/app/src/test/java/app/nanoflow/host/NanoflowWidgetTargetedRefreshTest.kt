package app.nanoflow.host

import android.appwidget.AppWidgetManager
import java.nio.file.Files
import java.nio.file.Path
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlin.test.assertTrue

class NanoflowWidgetTargetedRefreshTest {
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

  @Test
  fun `target resolves only while the exact widget is still installed`() {
    assertEquals(
      329,
      NanoflowWidgetTargetedRefresh.resolveTargetAppWidgetId(329, intArrayOf(326, 327, 328, 329)),
    )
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
  fun `targeted work is isolated from the global refresh chain`() {
    assertTrue(source.contains("nanoflow-widget-refresh-target"))
    assertTrue(source.contains("ExistingWorkPolicy.REPLACE"))
    assertTrue(source.contains("getAppWidgetIds"))
    assertTrue(source.contains("repository.refreshWidget(requested)"))
    assertTrue(source.contains("repository.refreshInstalledWidgets()"), "global fallback must stay reachable")
    assertTrue(source.contains("!inputData.keyValueMap.containsKey(TARGET_APP_WIDGET_ID_KEY)"), "invalid target work must not fall back to every widget")
    assertTrue(source.contains("emptyFlow()"), "stale ids must settle without a network pass")
    assertTrue(source.contains("private const val WORK_PREFIX = \"nanoflow-widget-refresh-target\""))
  }
}