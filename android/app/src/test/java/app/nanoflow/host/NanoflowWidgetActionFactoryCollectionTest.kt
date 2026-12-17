package app.nanoflow.host

import android.content.Context
import android.content.Intent
import android.util.SparseArray
import android.widget.RemoteViews
import java.lang.reflect.Field
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertTrue

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class NanoflowWidgetActionFactoryCollectionTest {
  private val context: Context
    get() = RuntimeEnvironment.getApplication()

  @Test
  fun `API31 collection signature forces one full migration update then allows partial`() {
    val model = emptyRenderModel()
    val legacySignature = "large-focus"
    val modernSignature = NanoflowWidgetRenderer.resolveLayoutSignature(model)

    assertEquals("large-focus|collection-direct-v1", modernSignature)
    assertFalse(
      shouldUsePartialWidgetUpdate(
        partialUpdate = true,
        forceFullUpdate = false,
        lastSignature = legacySignature,
        newSignature = modernSignature,
      ),
    )
    assertTrue(
      shouldUsePartialWidgetUpdate(
        partialUpdate = true,
        forceFullUpdate = false,
        lastSignature = modernSignature,
        newSignature = modernSignature,
      ),
    )
  }

  @Test
  fun `direct collection items are non-null for an empty API31 collection`() {
    val items = NanoflowWidgetRemoteCollectionAdapter.buildRemoteCollectionItemsForModel(
      context = context,
      appWidgetId = 42,
      listKind = NanoflowWidgetActionFactory.LIST_KIND_FOCUS_ACTIONS,
      model = emptyRenderModel(),
    )

    assertNotNull(items)
    assertEquals(0, items.itemCount)
    assertEquals(1, items.viewTypeCount)
    assertTrue(items.hasStableIds())
  }

  @Test
  fun `direct tabs collection exposes fill-in intents from the passed model snapshot`() {
    val snapshot = emptyRenderModel().copy(
      tasks = listOf(
        widgetTask("task-snapshot-a", "A", isMain = true),
        widgetTask("task-snapshot-b", "B", isMain = false),
      ),
    )
    val items = NanoflowWidgetRemoteCollectionAdapter.buildRemoteCollectionItemsForModel(
      context,
      appWidgetId = 42,
      listKind = NanoflowWidgetActionFactory.LIST_KIND_TABS,
      model = snapshot,
    )

    assertEquals(4, items.itemCount)
    assertEquals(nanoflowWidgetStableItemId("task-snapshot-a", "TAB", "TAB:0"), items.getItemId(0))
    val firstView = assertNotNull(items.getItemView(0))
    val secondView = assertNotNull(items.getItemView(1))
    assertEquals(R.layout.nano_widget_tab_item, firstView.layoutId)
    assertEquals(R.layout.nano_widget_tab_item, secondView.layoutId)
    assertFillInIntents(firstView) { intent ->
      assertTabFillInIntent(intent, appWidgetId = 42, taskIndex = 0, taskId = "task-snapshot-a")
    }
    assertFillInIntents(secondView) { intent ->
      assertTabFillInIntent(intent, appWidgetId = 42, taskIndex = 1, taskId = "task-snapshot-b")
    }

    val replacement = NanoflowWidgetRemoteCollectionAdapter.buildRemoteCollectionItemsForModel(
      context,
      appWidgetId = 43,
      listKind = NanoflowWidgetActionFactory.LIST_KIND_TABS,
      model = emptyRenderModel().copy(
        tasks = listOf(widgetTask("task-replacement", "Replacement", isMain = true)),
      ),
    )
    assertFillInIntents(assertNotNull(replacement.getItemView(0))) { intent ->
      assertTabFillInIntent(intent, appWidgetId = 43, taskIndex = 0, taskId = "task-replacement")
    }
    assertFillInIntents(assertNotNull(items.getItemView(1))) { intent ->
      assertTabFillInIntent(intent, appWidgetId = 42, taskIndex = 1, taskId = "task-snapshot-b")
    }
  }

  @Test
  fun `direct gate action collection exposes entry id and action from model snapshot`() {
    val snapshot = emptyRenderModel().copy(
      isGateMode = true,
      displayedGateEntryId = "entry-snapshot-gate",
      displayedGateEntryIsActionable = true,
      contentCards = listOf(WidgetContentCard(title = "Gate snapshot")),
    )
    val items = NanoflowWidgetRemoteCollectionAdapter.buildRemoteCollectionItemsForModel(
      context,
      appWidgetId = 44,
      listKind = NanoflowWidgetActionFactory.LIST_KIND_GATE_ACTIONS,
      model = snapshot,
    )

    assertEquals(2, items.itemCount)
    val readView = assertNotNull(items.getItemView(0))
    val completeView = assertNotNull(items.getItemView(1))
    assertEquals(R.layout.nano_widget_gate_action_item, readView.layoutId)
    assertEquals(R.layout.nano_widget_gate_action_item, completeView.layoutId)
    assertFillInIntents(readView) { intent ->
      assertGateFillInIntent(
        intent,
        appWidgetId = 44,
        entryId = "entry-snapshot-gate",
        action = NanoflowWidgetActionFactory.GATE_ACTION_READ,
      )
    }
    assertFillInIntents(completeView) { intent ->
      assertGateFillInIntent(
        intent,
        appWidgetId = 44,
        entryId = "entry-snapshot-gate",
        action = NanoflowWidgetActionFactory.GATE_ACTION_COMPLETE,
      )
    }
  }

  @Test
  fun `direct focus action collection exposes task id and action from model snapshot`() {
    val snapshot = emptyRenderModel().copy(
      tasks = listOf(
        widgetTask("task-snapshot-front", "Front", isMain = true),
        widgetTask("task-snapshot-backup", "Backup", isMain = false),
      ),
    )
    val items = NanoflowWidgetRemoteCollectionAdapter.buildRemoteCollectionItemsForModel(
      context,
      appWidgetId = 45,
      listKind = NanoflowWidgetActionFactory.LIST_KIND_FOCUS_ACTIONS,
      model = snapshot,
    )

    assertEquals(2, items.itemCount)
    val completeView = assertNotNull(items.getItemView(0))
    val waitView = assertNotNull(items.getItemView(1))
    assertEquals(R.layout.nano_widget_focus_action_item, completeView.layoutId)
    assertEquals(R.layout.nano_widget_focus_action_item, waitView.layoutId)
    assertFillInIntents(completeView) { intent ->
      assertFocusFillInIntent(
        intent,
        appWidgetId = 45,
        taskId = "task-snapshot-front",
        action = NanoflowWidgetActionFactory.FOCUS_ACTION_COMPLETE,
      )
    }
    assertFillInIntents(waitView) { intent ->
      assertFocusFillInIntent(
        intent,
        appWidgetId = 45,
        taskId = "task-snapshot-front",
        action = NanoflowWidgetActionFactory.FOCUS_ACTION_WAIT,
      )
    }
  }

  @Test
  fun `content collection retains two view types across gate and focus layouts`() {
    val gate = NanoflowWidgetRemoteCollectionAdapter.buildRemoteCollectionItemsForModel(
      context,
      appWidgetId = 42,
      listKind = NanoflowWidgetActionFactory.LIST_KIND_CONTENT,
      model = emptyRenderModel().copy(
        isGateMode = true,
        displayedGateEntryId = "entry-1",
        displayedGateEntryIsActionable = true,
        contentCards = listOf(WidgetContentCard(title = "Gate")),
      ),
    )
    val focus = NanoflowWidgetRemoteCollectionAdapter.buildRemoteCollectionItemsForModel(
      context,
      appWidgetId = 42,
      listKind = NanoflowWidgetActionFactory.LIST_KIND_CONTENT,
      model = emptyRenderModel().copy(contentCards = listOf(WidgetContentCard(title = "Focus"))),
    )

    assertEquals(2, gate.viewTypeCount)
    assertEquals(2, focus.viewTypeCount)
    assertEquals(R.layout.nano_widget_gate_card_item, assertNotNull(gate.getItemView(0)).layoutId)
    assertEquals(R.layout.nano_widget_content_item, assertNotNull(focus.getItemView(0)).layoutId)
  }

  @Test
  fun `onCreate leaves the collection dataset unloaded`() {
    val factory = NanoflowWidgetActionFactory(context, appWidgetId = 1)

    factory.onCreate()

    assertEquals(0, factory.getCount())
  }

  @Test
  fun `collection callbacks load the dataset in onDataSetChanged`() {
    val source = source("NanoflowWidgetActionFactory.kt")
    val onCreateBody = source.substringAfter("override fun onCreate()")
      .substringBefore("override fun onDataSetChanged()")
    val onDataSetChangedBody = source.substringAfter("override fun onDataSetChanged()")
      .substringBefore("override fun onDestroy()")

    assertTrue(!onCreateBody.contains("refreshItems()"))
    assertTrue(onDataSetChangedBody.contains("refreshItems()"))
  }

  private fun emptyRenderModel() = WidgetRenderModel(
    modeLabel = "Focus",
    statusBadge = null,
    title = "Focus",
    supportingLine = null,
    metricsLine = null,
    statusLine = "",
    primaryActionLabel = "Open",
    primaryAction = WidgetPrimaryAction.OPEN_FOCUS_TOOLS,
    tone = WidgetVisualTone.FOCUS,
    dockCount = 0,
    blackBoxCount = 0,
    showStatCards = false,
    isGateMode = false,
    showGatePager = false,
    gatePageIndicator = null,
    canPageBackward = false,
    canPageForward = false,
    compact = false,
    sizeTier = WidgetSizeTier.LARGE,
    showSetup = false,
    showAuthRequired = false,
    showUntrusted = false,
  )

  private fun widgetTask(
    taskId: String,
    title: String,
    isMain: Boolean,
  ) = WidgetTaskCard(
    taskId = taskId,
    title = title,
    projectTitle = "Project",
    isMain = isMain,
    valid = true,
  )

  private fun assertTabFillInIntent(
    intent: Intent,
    appWidgetId: Int,
    taskIndex: Int,
    taskId: String,
  ) {
    assertEquals(appWidgetId, intent.getIntExtra(NanoflowWidgetReceiver.EXTRA_APP_WIDGET_ID, -1))
    assertEquals(
      NanoflowWidgetActionFactory.ITEM_TYPE_TAB,
      intent.getStringExtra(NanoflowWidgetReceiver.EXTRA_ITEM_TYPE),
    )
    assertEquals(taskIndex, intent.getIntExtra(NanoflowWidgetReceiver.EXTRA_TASK_INDEX, -1))
    assertEquals(taskId, intent.getStringExtra(NanoflowWidgetReceiver.EXTRA_TASK_ID))
  }

  private fun assertGateFillInIntent(
    intent: Intent,
    appWidgetId: Int,
    entryId: String,
    action: String,
  ) {
    assertEquals(appWidgetId, intent.getIntExtra(NanoflowWidgetReceiver.EXTRA_APP_WIDGET_ID, -1))
    assertEquals(
      NanoflowWidgetActionFactory.ITEM_TYPE_GATE_ACTION,
      intent.getStringExtra(NanoflowWidgetReceiver.EXTRA_ITEM_TYPE),
    )
    assertEquals(entryId, intent.getStringExtra(NanoflowWidgetReceiver.EXTRA_GATE_ENTRY_ID))
    assertEquals(action, intent.getStringExtra(NanoflowWidgetActionFactory.EXTRA_GATE_ACTION))
  }

  private fun assertFocusFillInIntent(
    intent: Intent,
    appWidgetId: Int,
    taskId: String,
    action: String,
  ) {
    assertEquals(appWidgetId, intent.getIntExtra(NanoflowWidgetReceiver.EXTRA_APP_WIDGET_ID, -1))
    assertEquals(
      NanoflowWidgetActionFactory.ITEM_TYPE_FOCUS_ACTION,
      intent.getStringExtra(NanoflowWidgetReceiver.EXTRA_ITEM_TYPE),
    )
    assertEquals(taskId, intent.getStringExtra(NanoflowWidgetReceiver.EXTRA_TASK_ID))
    assertEquals(action, intent.getStringExtra(NanoflowWidgetActionFactory.EXTRA_FOCUS_ACTION))
  }

  private fun assertFillInIntents(
    views: RemoteViews,
    assertion: (Intent) -> Unit,
  ): Intent {
    val intents = clickFillInIntents(views)
    assertTrue(intents.isNotEmpty(), "A clickable collection item must expose a real fill-in intent")
    intents.forEach(assertion)
    return intents.first()
  }

  private fun clickFillInIntents(views: RemoteViews): List<Intent> {
    val actions = readFieldOrNull(views, "mActions") as? List<*> ?: emptyList<Any?>()
    val responseIntents = actions.mapNotNull { action ->
      if (action == null) return@mapNotNull null
      val response = readFieldOrNull(action, "mResponse") ?: readFieldOrNull(action, "response")
      response?.let { readFieldOrNull(it, "mFillIntent") } as? Intent
    }
    if (responseIntents.isNotEmpty()) return responseIntents

    val reflectionIntents = actions.mapNotNull { action ->
      if (action == null) return@mapNotNull null
      val methodName = readFieldOrNull(action, "mMethodName") as? String
        ?: readFieldOrNull(action, "methodName") as? String
      val value = readFieldOrNull(action, "mValue") ?: readFieldOrNull(action, "value")
      if (methodName == "setOnClickFillInIntent") value as? Intent else null
    }
    if (reflectionIntents.isNotEmpty()) return reflectionIntents

    val stored = readFieldOrNull(views, "mFillInIntent") as? SparseArray<*> ?: return emptyList()
    return buildList {
      for (index in 0 until stored.size()) {
        (stored.valueAt(index) as? Intent)?.let(::add)
      }
    }
  }

  private fun readFieldOrNull(instance: Any, fieldName: String): Any? {
    var type: Class<*>? = instance.javaClass
    while (type != null) {
      try {
        val field: Field = type.getDeclaredField(fieldName)
        field.isAccessible = true
        return field.get(instance)
      } catch (_: NoSuchFieldException) {
        type = type.superclass
      }
    }
    return null
  }

  private fun source(fileName: String): String {
    val candidates = listOf(
      java.nio.file.Path.of("src/main/java/app/nanoflow/host/$fileName"),
      java.nio.file.Path.of("app/src/main/java/app/nanoflow/host/$fileName"),
      java.nio.file.Path.of("android/app/src/main/java/app/nanoflow/host/$fileName"),
    )
    return candidates.firstOrNull(java.nio.file.Files::exists)
      ?.toFile()
      ?.readText()
      ?: error("$fileName was not found from ${java.nio.file.Path.of("").toAbsolutePath()}")
  }
}
