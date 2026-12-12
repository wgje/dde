package app.nanoflow.host

import android.Manifest
import android.content.ComponentName
import android.content.Context
import android.content.pm.PackageManager
import androidx.test.core.app.ApplicationProvider
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import kotlin.test.assertEquals
import kotlin.test.assertTrue

/**
 * 导出 receiver 的安全边界。
 *
 * 该 receiver 既接系统 AppWidget 生命周期广播，也接 App 自己创建的 PendingIntent 广播。
 * 若导出但无权限，任意第三方应用可显式发送 ACTION_CLICK_ITEM，借本 App 已鉴权的
 * widget token 触发写入。BIND_APPWIDGET 只放行系统/Launcher 与组件所属 UID 自身。
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class NanoflowWidgetReceiverProtectionTest {
  private val context: Context = ApplicationProvider.getApplicationContext()

  @Test
  fun `widget receiver requires BIND_APPWIDGET from other apps`() {
    val info = context.packageManager.getReceiverInfo(
      ComponentName(context, NanoflowWidgetReceiver::class.java),
      PackageManager.GET_PERMISSIONS,
    )

    assertEquals(Manifest.permission.BIND_APPWIDGET, info.permission)
    assertTrue(info.exported, "system and launcher must still deliver AppWidget broadcasts")
    assertTrue(info.enabled)
  }

  @Test
  fun `permission hardening keeps AppWidget provider registration intact`() {
    val info = context.packageManager.getReceiverInfo(
      ComponentName(context, NanoflowWidgetReceiver::class.java),
      PackageManager.GET_META_DATA,
    )

    assertTrue(
      info.metaData?.containsKey("android.appwidget.provider") == true,
      "receiver must keep the AppWidget provider metadata",
    )
  }
}
