package app.nanoflow.host

import android.content.Context
import android.graphics.Rect
import android.view.View
import android.view.ViewGroup
import android.widget.BaseAdapter
import android.widget.FrameLayout
import android.widget.GridView
import android.widget.RemoteViews
import android.widget.TextView
import androidx.test.core.app.ApplicationProvider
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import kotlin.test.assertEquals
import kotlin.test.assertTrue

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], qualifiers = "w220dp-h120dp-mdpi")
class NanoflowWidgetMediumFocusLayoutTest {
  private val context: Context = ApplicationProvider.getApplicationContext()

  @Test
  fun `medium focus actions and four slots fit at the 220 by 120 floor`() {
    assertFloorGeometry(focusWaitMenuOpen = false)
  }

  @Test
  fun `medium focus wait presets fit at the 220 by 120 floor`() {
    assertFloorGeometry(focusWaitMenuOpen = true)
  }

  @Test
  fun `medium replay diagnostic keeps the fourth slot clear at the floor`() {
    assertFloorGeometry(focusWaitMenuOpen = false, showReplayDiagnostics = true)
  }

  private fun assertFloorGeometry(
    focusWaitMenuOpen: Boolean,
    showReplayDiagnostics: Boolean = false,
  ) {
    for (useRemoteCollection in listOf(true, false)) {
      assertFloorGeometryOnce(focusWaitMenuOpen, showReplayDiagnostics, useRemoteCollection)
    }
  }

  private fun assertFloorGeometryOnce(
    focusWaitMenuOpen: Boolean,
    showReplayDiagnostics: Boolean,
    useRemoteCollection: Boolean,
  ) {
    val model = focusModel(focusWaitMenuOpen)
    val root = NanoflowWidgetRenderer.render(
      context,
      APP_WIDGET_ID,
      model,
      showReplayDiagnostics,
    ).apply(context, FrameLayout(context)) as ViewGroup
    val tabList = root.findViewById<GridView>(R.id.nano_widget_tab_list)
    val actions = root.findViewById<GridView>(R.id.nano_widget_focus_actions_list)
    val presets = root.findViewById<GridView>(R.id.nano_widget_focus_wait_presets_list)
    val footer = root.findViewById<View>(R.id.nano_widget_footer_label)

    bindCollection(tabList, NanoflowWidgetActionFactory.LIST_KIND_TABS, model, useRemoteCollection)
    bindCollection(
      if (focusWaitMenuOpen) presets else actions,
      if (focusWaitMenuOpen) {
        NanoflowWidgetActionFactory.LIST_KIND_FOCUS_WAIT_PRESETS
      } else {
        NanoflowWidgetActionFactory.LIST_KIND_FOCUS_ACTIONS
      },
      model,
      useRemoteCollection,
    )

    root.measure(
      View.MeasureSpec.makeMeasureSpec(FLOOR_WIDTH_DP, View.MeasureSpec.EXACTLY),
      View.MeasureSpec.makeMeasureSpec(FLOOR_HEIGHT_DP, View.MeasureSpec.EXACTLY),
    )
    root.layout(0, 0, FLOOR_WIDTH_DP, FLOOR_HEIGHT_DP)

    val visibleCollection = if (focusWaitMenuOpen) presets else actions
    assertEquals(4, tabList.adapter.count, "all four focus slots must remain present")
    assertEquals(if (focusWaitMenuOpen) 4 else 2, visibleCollection.adapter.count)
    assertEquals(4, tabList.childCount, "all four focus slots must be laid out at the floor")
    assertEquals(View.VISIBLE, footer.visibility)
    assertTrue(footer.width > 0)
    assertFits(root, footer, "footer")
    assertFits(root, tabList, "tab list")
    for (index in 0 until tabList.childCount) {
      val slot = tabList.getChildAt(index)
      assertFits(root, slot, "tab slot $index")
      assertTrue(slot.width >= 32, "tab slot $index collapsed to ${slot.width}px")
    }
    assertFits(root, visibleCollection, "focus actions or presets")
    if (focusWaitMenuOpen) {
      assertEquals(View.GONE, actions.visibility)
      assertEquals(View.VISIBLE, presets.visibility)
      assertEquals(4, presets.childCount, "all four wait presets must be laid out at the floor")
      for (index in 0 until presets.childCount) {
        assertFits(root, presets.getChildAt(index), "wait preset $index")
      }
    } else {
      assertEquals(View.VISIBLE, actions.visibility)
      assertEquals(View.GONE, presets.visibility)
      assertEquals(2, actions.childCount, "Complete and Wait must both be laid out at the floor")
      for (index in 0 until actions.childCount) {
        assertFits(root, actions.getChildAt(index), "focus action $index")
      }
    }
    if (showReplayDiagnostics) {
      val diagnostic = root.findViewById<View>(R.id.nano_widget_replay_diagnostic)
      assertFits(root, diagnostic, "replay diagnostic")
      assertNoOverlap(root, tabList.getChildAt(3), diagnostic, "fourth tab and replay diagnostic")
    }
  }

  private fun bindCollection(
    grid: GridView,
    kind: String,
    model: WidgetRenderModel,
    useRemoteCollection: Boolean,
  ) {
    val factory = NanoflowWidgetActionFactory(context, APP_WIDGET_ID, kind)
    val collection = factory.buildFocusCollection(model)
    // Exercise both API 31+ RemoteCollectionItems and the API 28-30 factory callback.
    val alternateRow = (if (useRemoteCollection) factory.getViewAt(0) else collection.getItemView(0))
      .apply(context, FrameLayout(context))
    assertTrue(alternateRow is ViewGroup)
    val labelId = if (kind == NanoflowWidgetActionFactory.LIST_KIND_TABS) {
      R.id.nano_widget_tab_label
    } else {
      R.id.nano_widget_focus_action_label
    }
    assertTrue(alternateRow.findViewById<TextView>(labelId).text.isNotBlank())
    grid.adapter = object : BaseAdapter() {
      override fun getCount(): Int = collection.itemCount
      override fun getItem(position: Int): Any = position
      override fun getItemId(position: Int): Long = collection.getItemId(position)
      override fun getView(position: Int, convertView: View?, parent: ViewGroup): View =
        if (useRemoteCollection) {
          collection.getItemView(position).apply(context, parent)
        } else {
          factory.getViewAt(position).apply(context, parent)
        }
    }
  }

  private fun assertNoOverlap(root: ViewGroup, first: View, second: View, label: String) {
    val firstBounds = Rect(0, 0, first.width, first.height)
    val secondBounds = Rect(0, 0, second.width, second.height)
    root.offsetDescendantRectToMyCoords(first, firstBounds)
    root.offsetDescendantRectToMyCoords(second, secondBounds)
    assertTrue(!firstBounds.intersect(secondBounds), "$label overlap: $firstBounds / $secondBounds")
  }

  private fun assertFits(root: ViewGroup, view: View, label: String) {
    assertEquals(View.VISIBLE, view.visibility, "$label must remain visible")
    assertTrue(view.width > 0 && view.height > 0, "$label must have non-zero geometry")
    val bounds = Rect(0, 0, view.width, view.height)
    root.offsetDescendantRectToMyCoords(view, bounds)
    assertTrue(
      bounds.left >= 0 && bounds.top >= 0 && bounds.right <= root.width && bounds.bottom <= root.height,
      "$label outside ${root.width}x${root.height}: $bounds",
    )
  }

  private fun focusModel(focusWaitMenuOpen: Boolean): WidgetRenderModel = WidgetRenderModel(
    focusSessionId = "session-medium",
    modeLabel = "专注",
    statusBadge = "刚刚",
    title = "当前任务",
    supportingLine = null,
    metricsLine = null,
    statusLine = "刚刚",
    primaryActionLabel = "打开",
    primaryAction = WidgetPrimaryAction.OPEN_FOCUS_TOOLS,
    tone = WidgetVisualTone.FOCUS,
    dockCount = 4,
    blackBoxCount = 0,
    showStatCards = false,
    isGateMode = false,
    showGatePager = false,
    gatePageIndicator = null,
    canPageBackward = false,
    canPageForward = false,
    compact = false,
    sizeTier = WidgetSizeTier.MEDIUM,
    showSetup = false,
    showAuthRequired = false,
    showUntrusted = false,
    tasks = listOf(
      WidgetTaskCard("task-1", "主任务", null, isMain = true),
      WidgetTaskCard("task-2", "副任务二", null, isMain = false),
      WidgetTaskCard("task-3", "副任务三", null, isMain = false),
      WidgetTaskCard("task-4", "副任务四", null, isMain = false),
    ),
    syncBadgeLabel = "刚刚",
    focusWaitMenuOpen = focusWaitMenuOpen,
  )

  private companion object {
    const val APP_WIDGET_ID = 220120
    const val FLOOR_WIDTH_DP = 220
    const val FLOOR_HEIGHT_DP = 120
  }
}
