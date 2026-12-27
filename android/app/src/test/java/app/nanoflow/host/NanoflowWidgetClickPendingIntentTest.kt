package app.nanoflow.host

import android.app.Application
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.pm.ActivityInfo
import android.content.pm.PackageManager
import androidx.test.core.app.ApplicationProvider
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows
import org.robolectric.annotation.Config
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotEquals
import kotlin.test.assertNotNull
import kotlin.test.assertTrue

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class NanoflowWidgetClickPendingIntentTest {
  private val context: Context = ApplicationProvider.getApplicationContext()

  @Test
  fun `widget task is private bounded and separate from the desktop task`() {
    val manager = context.packageManager
    val widget = manager.getActivityInfo(ComponentName(context, NanoflowWidgetWorkspaceEntryActivity::class.java), PackageManager.GET_META_DATA)
    val desktop = manager.getActivityInfo(ComponentName(context, NanoflowTwaLauncherActivity::class.java), PackageManager.GET_META_DATA)
    assertEquals(ActivityInfo.LAUNCH_SINGLE_TASK, widget.launchMode)
    assertTrue(widget.flags and ActivityInfo.FLAG_EXCLUDE_FROM_RECENTS != 0)
    assertFalse(widget.exported)
    assertNotEquals(desktop.taskAffinity, widget.taskAffinity)
    assertEquals(ActivityInfo.LAUNCH_MULTIPLE, desktop.launchMode)
    val urlKey = "android.support.customtabs.trusted.DEFAULT_URL"
    assertNotNull(desktop.metaData.getString(urlKey))
    assertEquals(desktop.metaData.getString(urlKey), widget.metaData.getString(urlKey))
  }

  @Test
  fun `root workspace click is a direct explicit activity pending intent`() {
    val pending = NanoflowWidgetReceiver.primaryActionPendingIntent(
      context, 326, WidgetPrimaryAction.OPEN_WORKSPACE,
    )
    val shadow = Shadows.shadowOf(pending)
    val intent = shadow.savedIntent

    assertTrue(shadow.isActivity)
    assertTrue(shadow.isImmutable)
    assertEquals(context.packageName, intent.`package`)
    assertEquals(context.packageName, intent.component?.packageName)
    assertEquals(NanoflowWidgetWorkspaceEntryActivity::class.java.name, intent.component?.className)
    assertTrue(intent.flags and Intent.FLAG_ACTIVITY_NEW_TASK != 0)
    assertEquals(0, intent.flags and (Intent.FLAG_ACTIVITY_CLEAR_TASK or Intent.FLAG_ACTIVITY_MULTIPLE_TASK or Intent.FLAG_ACTIVITY_NEW_DOCUMENT))
    assertEquals(326, intent.getIntExtra(NanoflowWidgetReceiver.EXTRA_APP_WIDGET_ID, -1))
    assertEquals("nanoflow-widget", intent.data?.scheme)
  }

  @Test
  fun `root pending intent send reaches the installed activity component`() {
    val pending = NanoflowWidgetReceiver.primaryActionPendingIntent(
      context, 326, WidgetPrimaryAction.OPEN_WORKSPACE,
    )

    pending.send()
    val started = Shadows.shadowOf(context as Application).nextStartedActivity

    assertNotNull(started)
    assertEquals(context.packageName, started.component?.packageName)
    assertEquals(NanoflowWidgetWorkspaceEntryActivity::class.java.name, started.component?.className)
    assertEquals(326, started.getIntExtra(NanoflowWidgetReceiver.EXTRA_APP_WIDGET_ID, -1))
  }

  @Test
  fun `blocked gate root still opens workspace directly`() {
    val pending = NanoflowWidgetReceiver.primaryActionPendingIntent(
      context, 329, WidgetPrimaryAction.BLOCK_GATE_ACTIONS,
    )
    val shadow = Shadows.shadowOf(pending)
    assertTrue(shadow.isActivity)
    assertEquals(context.packageName, shadow.savedIntent.component?.packageName)
    assertEquals(NanoflowWidgetWorkspaceEntryActivity::class.java.name, shadow.savedIntent.component?.className)
    assertEquals(NanoFlowLaunchIntent.OPEN_WORKSPACE.name, shadow.savedIntent.getStringExtra("extra.LAUNCH_INTENT"))
  }

  @Test
  fun `blocked gate content card uses direct activity template`() {
    val pending = NanoflowWidgetReceiver.contentListClickTemplatePendingIntent(
      context, 329, WidgetPrimaryAction.BLOCK_GATE_ACTIONS,
    )
    val shadow = Shadows.shadowOf(pending)
    assertTrue(shadow.isActivity)
    assertFalse(shadow.isImmutable)
    assertEquals(NanoflowWidgetWorkspaceEntryActivity::class.java.name, shadow.savedIntent.component?.className)
  }

  @Test
  fun `blocked gate root and collection use distinct pending intent identities`() {
    val root = NanoflowWidgetReceiver.primaryActionPendingIntent(
      context, 329, WidgetPrimaryAction.BLOCK_GATE_ACTIONS,
    )
    val collection = NanoflowWidgetReceiver.contentListClickTemplatePendingIntent(
      context, 329, WidgetPrimaryAction.BLOCK_GATE_ACTIONS,
    )

    assertNotEquals(Shadows.shadowOf(root).requestCode, Shadows.shadowOf(collection).requestCode)
    assertTrue(Shadows.shadowOf(root).isImmutable)
    assertFalse(Shadows.shadowOf(collection).isImmutable)
    assertTrue(Shadows.shadowOf(root).isActivity)
    assertTrue(Shadows.shadowOf(collection).isActivity)
  }

  @Test
  fun `content list template is mutable direct activity target`() {
    val pending = NanoflowWidgetReceiver.contentListClickTemplatePendingIntent(
      context, 327, WidgetPrimaryAction.OPEN_FOCUS_TOOLS,
    )
    val shadow = Shadows.shadowOf(pending)
    val intent = shadow.savedIntent

    assertTrue(shadow.isActivity)
    assertFalse(shadow.isImmutable)
    assertEquals(context.packageName, intent.component?.packageName)
    assertEquals(NanoflowWidgetWorkspaceEntryActivity::class.java.name, intent.component?.className)
    assertTrue(intent.flags and Intent.FLAG_ACTIVITY_NEW_TASK != 0)
    assertEquals(0, intent.flags and (Intent.FLAG_ACTIVITY_CLEAR_TASK or Intent.FLAG_ACTIVITY_MULTIPLE_TASK or Intent.FLAG_ACTIVITY_NEW_DOCUMENT))
    assertEquals(327, intent.getIntExtra(NanoflowWidgetReceiver.EXTRA_APP_WIDGET_ID, -1))
  }

  @Test
  fun `request codes and data separate widget and primary action identities`() {
    val workspace326 = NanoflowWidgetReceiver.primaryActionPendingIntent(
      context, 326, WidgetPrimaryAction.OPEN_WORKSPACE,
    )
    val focus326 = NanoflowWidgetReceiver.primaryActionPendingIntent(
      context, 326, WidgetPrimaryAction.OPEN_FOCUS_TOOLS,
    )
    val workspace327 = NanoflowWidgetReceiver.primaryActionPendingIntent(
      context, 327, WidgetPrimaryAction.OPEN_WORKSPACE,
    )

    assertNotEquals(Shadows.shadowOf(workspace326).requestCode, Shadows.shadowOf(focus326).requestCode)
    assertNotEquals(Shadows.shadowOf(workspace326).requestCode, Shadows.shadowOf(workspace327).requestCode)
    assertNotEquals(Shadows.shadowOf(workspace326).savedIntent.data, Shadows.shadowOf(focus326).savedIntent.data)
    assertNotEquals(Shadows.shadowOf(workspace326).savedIntent.data, Shadows.shadowOf(workspace327).savedIntent.data)
  }

  @Test
  fun `content fill in preserves widget task action extras`() {
    val factory = NanoflowWidgetActionFactory(
      context,
      328,
      NanoflowWidgetActionFactory.LIST_KIND_CONTENT,
    )
    val item = NanoflowWidgetActionFactory.ActionItem(
      label = "Task",
      selected = false,
      kind = NanoflowWidgetActionFactory.ActionItem.Kind.TAB,
      taskIndex = 2,
      taskId = "task-stable",
    )

    val fill = factory.buildFillInIntent(item)

    assertEquals(328, fill.getIntExtra(NanoflowWidgetReceiver.EXTRA_APP_WIDGET_ID, -1))
    assertEquals(NanoflowWidgetActionFactory.ITEM_TYPE_TAB, fill.getStringExtra(NanoflowWidgetReceiver.EXTRA_ITEM_TYPE))
    assertEquals(2, fill.getIntExtra(NanoflowWidgetReceiver.EXTRA_TASK_INDEX, -1))
    assertEquals("task-stable", fill.getStringExtra(NanoflowWidgetReceiver.EXTRA_TASK_ID))
    assertTrue(fill.component == null)
    assertTrue(fill.`package` == null)
  }
}
