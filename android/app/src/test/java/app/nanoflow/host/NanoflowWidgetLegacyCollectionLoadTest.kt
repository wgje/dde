package app.nanoflow.host

import android.appwidget.AppWidgetManager
import android.content.Context
import android.content.Intent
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
@Config(sdk = [30])
class NanoflowWidgetLegacyCollectionLoadTest {
  private val context: Context
    get() = RuntimeEnvironment.getApplication()

  @Test
  fun `legacy API30 renderer binds service adapter intents without loading API31 collection type`() {
    val appWidgetId = 46
    val model = WidgetRenderModel(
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
      tasks = listOf(
        WidgetTaskCard(
          taskId = "task-legacy",
          title = "Legacy task",
          projectTitle = "Legacy project",
          isMain = true,
          valid = true,
        ),
      ),
    )

    val views = NanoflowWidgetRenderer.render(context, appWidgetId = appWidgetId, model = model)
    assertEquals("large-focus", NanoflowWidgetRenderer.resolveLayoutSignature(model))

    val bindings = legacyAdapterBindings(views).associateBy { it.viewId }
    val expectedKinds = mapOf(
      R.id.nano_widget_tab_list to NanoflowWidgetActionFactory.LIST_KIND_TABS,
      R.id.nano_widget_focus_actions_list to NanoflowWidgetActionFactory.LIST_KIND_FOCUS_ACTIONS,
      R.id.nano_widget_focus_wait_presets_list to NanoflowWidgetActionFactory.LIST_KIND_FOCUS_WAIT_PRESETS,
    )
    assertEquals(expectedKinds.keys, bindings.keys)
    expectedKinds.forEach { (viewId, listKind) ->
      val binding = assertNotNull(bindings[viewId], "Missing legacy adapter binding for viewId=$viewId")
      assertEquals(appWidgetId, binding.intent.getIntExtra(AppWidgetManager.EXTRA_APPWIDGET_ID, -1))
      assertEquals(listKind, binding.intent.getStringExtra(NanoflowWidgetReceiver.EXTRA_LIST_KIND))
      assertEquals(
        NanoflowWidgetActionService::class.java.name,
        binding.intent.component?.className,
      )
      assertEquals(
        "nanoflow://widget/actions/$appWidgetId/$listKind",
        binding.intent.dataString,
      )
    }

    // Robolectric may expose newer Android classes on its test classpath even for SDK30.
    // Production legacy entry classes must not require that type in their method descriptors.
    listOf(NanoflowWidgetActionFactory::class.java, NanoflowWidgetRenderer::class.java).forEach { type ->
      type.declaredMethods.forEach { method ->
        assertFalse(method.returnType.name.contains("RemoteCollectionItems"))
        assertFalse(method.parameterTypes.any { it.name.contains("RemoteCollectionItems") })
      }
    }
  }

  @Test
  fun `legacy API30 factory still constructs and leaves loading to onDataSetChanged`() {
    val factory = NanoflowWidgetActionFactory(context, appWidgetId = 47)
    factory.onCreate()
    assertEquals(0, factory.count)
    assertTrue(factory.getViewTypeCount() >= 1)
  }

  private fun legacyAdapterBindings(views: RemoteViews): List<LegacyAdapterBinding> {
    val actions = readFieldOrNull(views, "mActions") as? List<*> ?: emptyList<Any?>()
    return actions.mapNotNull { action ->
      if (action == null) return@mapNotNull null
      val intent = readFieldOrNull(action, "intent") as? Intent
        ?: readFieldOrNull(action, "mIntent") as? Intent
        ?: return@mapNotNull null
      val viewId = readFieldOrNull(action, "viewId") as? Int
        ?: readFieldOrNull(action, "mViewId") as? Int
        ?: return@mapNotNull null
      LegacyAdapterBinding(viewId = viewId, intent = intent)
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

  private data class LegacyAdapterBinding(
    val viewId: Int,
    val intent: Intent,
  )
}
