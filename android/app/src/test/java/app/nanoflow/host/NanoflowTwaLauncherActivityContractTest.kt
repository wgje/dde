package app.nanoflow.host

import android.content.Context
import android.content.DialogInterface
import android.os.Looper
import androidx.test.core.app.ApplicationProvider
import java.nio.file.Files
import java.nio.file.Path
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertTrue
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.shadows.ShadowAlertDialog
import org.robolectric.shadows.ShadowToast

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class NanoflowTwaLauncherActivityContractTest {
  private val source: String by lazy {
    val candidates = listOf(
      Path.of("src/main/java/app/nanoflow/host/NanoflowTwaLauncherActivity.kt"),
      Path.of("app/src/main/java/app/nanoflow/host/NanoflowTwaLauncherActivity.kt"),
      Path.of("android/app/src/main/java/app/nanoflow/host/NanoflowTwaLauncherActivity.kt"),
    )
    val sourcePath = candidates.firstOrNull(Files::exists)
      ?: error("NanoflowTwaLauncherActivity.kt was not found from ${Path.of("").toAbsolutePath()}")
    sourcePath.toFile().readText()
  }

  @Test
  fun `launcher path never blocks while resolving a widget URL`() {
    assertFalse(source.contains("import kotlinx.coroutines.runBlocking"))
    assertFalse(Regex("""\brunBlocking\s*\{""").containsMatchIn(source))
  }

  @Test
  fun `getLaunchingUrl only returns the winning cached URL`() {
    val body = functionBody("override fun getLaunchingUrl")

    assertTrue(body.contains("cachedLaunchUri"))
    listOf(
      "NanoflowWidgetRepository",
      "buildLaunchUri",
      "resolveLaunchingUrl",
      "runBlocking",
    ).forEach { forbidden ->
      assertFalse(body.contains(forbidden), "getLaunchingUrl must not contain $forbidden")
    }
  }

  @Test
  fun `manual ABH launch caches the winning URL before launchTwa`() {
    assertTrue(source.contains("override fun shouldLaunchImmediately(): Boolean = false"))
    assertTrue(source.contains("lifecycleScope"))
    assertTrue(source.contains("LifecycleOwner"))

    val body = functionBody("private fun commitPreparedLaunch")
    val cacheIndex = body.indexOf("cachedLaunchUri =")
    val telemetryIndex = body.indexOf("logLaunchStarted(")
    val launchIndex = body.indexOf("launchTwa()")

    assertTrue(cacheIndex >= 0, "winning URL must be cached")
    assertTrue(telemetryIndex > cacheIndex, "winning URL must be cached before telemetry")
    assertTrue(launchIndex > telemetryIndex, "telemetry must describe the URL passed to launchTwa")
  }

  @Test
  fun `failed widget preparation finishes with retry toast and no unbound launch`() {
    val context = ApplicationProvider.getApplicationContext<Context>()
    NanoflowTwaLauncherActivity.widgetLaunchUriBuilderForTest = { _, _, _, _, _, _, _ ->
      throw NanoflowWidgetBootstrapTicketUnavailable(TICKET_REASON_READ)
    }
    try {
      val activity = Robolectric.buildActivity(
        NanoflowTwaLauncherActivity::class.java,
        NanoflowTwaLauncherActivity.intentForWidget(
          context,
          342,
          NanoFlowLaunchIntent.OPEN_WORKSPACE,
        ),
      ).setup().get()

      val deadlineNanos = System.nanoTime() + 3_000_000_000L
      while (!activity.isFinishing && System.nanoTime() < deadlineNanos) {
        shadowOf(Looper.getMainLooper()).idle()
        Thread.sleep(10)
      }
      shadowOf(Looper.getMainLooper()).idle()

      assertTrue(activity.isFinishing, "failed preparation must close the trampoline")
      assertEquals(
        context.getString(R.string.nanoflow_widget_bootstrap_failed_toast),
        ShadowToast.getTextOfLatestToast(),
      )
      assertFailsWith<IllegalStateException> {
        val getLaunchingUrl = NanoflowTwaLauncherActivity::class.java
          .getDeclaredMethod("getLaunchingUrl")
          .apply { isAccessible = true }
        try {
          getLaunchingUrl.invoke(activity)
        } catch (error: java.lang.reflect.InvocationTargetException) {
          throw error.targetException
        }
      }
    } finally {
      NanoflowTwaLauncherActivity.resetLaunchTestState()
    }
  }

  @Test
  fun `owner recovery failure opens explicit rebind dialog without finishing`() {
    val context = ApplicationProvider.getApplicationContext<Context>()
    val evidence = NanoflowWidgetOwnerRecoveryEvidence(
      raw = "{corrupt",
      sha256 = "0".repeat(64),
      recordedAtMs = 1_000L,
      scope = NanoflowWidgetOwnerScope(
        installationId = "11111111-1111-4111-8111-111111111111",
        deviceId = "22222222-2222-4222-8222-222222222222",
        hostInstanceId = "342",
      ),
      reason = "owner-identity-decode",
    )
    NanoflowTwaLauncherActivity.widgetLaunchUriBuilderForTest = { _, _, _, _, _, _, _ ->
      throw NanoflowWidgetOwnerRecoveryRequiredException(evidence)
    }
    try {
      val activity = Robolectric.buildActivity(
        NanoflowTwaLauncherActivity::class.java,
        NanoflowTwaLauncherActivity.intentForWidget(
          context,
          342,
          NanoFlowLaunchIntent.OPEN_WORKSPACE,
        ),
      ).setup().get()

      val deadlineNanos = System.nanoTime() + 3_000_000_000L
      while (ShadowAlertDialog.getLatestAlertDialog() == null && System.nanoTime() < deadlineNanos) {
        shadowOf(Looper.getMainLooper()).idle()
        Thread.sleep(10)
      }
      shadowOf(Looper.getMainLooper()).idle()

      val dialog = assertNotNull(ShadowAlertDialog.getLatestAlertDialog())
      assertTrue(dialog.isShowing)
      assertFalse(activity.isFinishing)
      assertEquals(
        context.getString(R.string.nanoflow_widget_recovery_confirm_title),
        shadowOf(dialog).getTitle()?.toString(),
      )

      dialog.getButton(DialogInterface.BUTTON_NEGATIVE).performClick()
      shadowOf(Looper.getMainLooper()).idle()
      assertTrue(activity.isFinishing)
    } finally {
      NanoflowTwaLauncherActivity.resetLaunchTestState()
    }
  }

  @Test
  fun `failed widget preparation releases splash and finishes without an unbound launch`() {
    val dispatch = functionBody("private fun launchFromCurrentIntent")
    assertTrue(dispatch.contains("handleLaunchPreparationFailure(request, error)"))
    val failure = functionBody("private fun handleLaunchPreparationFailure")
    assertTrue(failure.contains("logLaunchPreparationFailed(request, error)"))
    assertTrue(failure.contains("releaseSplashHold(\"launch-preparation-failed\")"))
    assertTrue(failure.contains("nanoflow_widget_bootstrap_failed_toast"))
    assertTrue(failure.contains("finish()"))
    assertFalse(failure.contains("launchImmediately"))
    assertFalse(failure.contains("commitPreparedLaunch"))
    val telemetry = functionBody("private fun logLaunchPreparationFailed")
    assertTrue(telemetry.contains("NanoflowWidgetBootstrapTicketUnavailable)?.reason"))
    assertFalse(telemetry.contains("error.message"))
  }
  @Test
  fun `ordinary icon launch stays synchronous`() {
    val dispatchBody = functionBody("private fun launchFromCurrentIntent")
    assertTrue(dispatchBody.contains("AppWidgetManager.INVALID_APPWIDGET_ID"))
    assertTrue(dispatchBody.contains("launchImmediately(request)"))

    val immediateBody = functionBody("private fun launchImmediately")
    assertTrue(immediateBody.contains("NanoflowBootstrapContract.buildLaunchUri"))
    assertTrue(immediateBody.contains("commitPreparedLaunch"))
    assertFalse(immediateBody.contains("launchCoordinator"))
    assertFalse(immediateBody.contains("lifecycleScope"))
  }

  @Test
  fun `external gate mutation extras are downgraded to safe focus navigation`() {
    val entryId = "11111111-1111-4111-8111-111111111111"
    listOf(
      NanoFlowLaunchIntent.MARK_GATE_READ,
      NanoFlowLaunchIntent.MARK_GATE_COMPLETE,
    ).forEach { requested ->
      val selection = selectSafeActivityLaunch(requested)
      assertEquals(NanoFlowLaunchIntent.OPEN_FOCUS_TOOLS, selection.launchIntent)

      val launchUri = NanoflowBootstrapContract.buildLaunchUri(
        NanoFlowEntrySource.TWA,
        selection.launchIntent,
        bridgeContext = null,
        gateEntryId = null,
      ).toString()
      assertTrue(launchUri.contains("intent=open-focus-tools"))
      assertFalse(launchUri.contains("mark-gate-"))
      assertFalse(launchUri.contains("widgetGateEntryId"))
    }
  }

  @Test
  fun `launcher navigation intents remain unchanged`() {
    listOf(
      NanoFlowLaunchIntent.OPEN_WORKSPACE,
      NanoFlowLaunchIntent.OPEN_FOCUS_TOOLS,
      NanoFlowLaunchIntent.OPEN_BLACKBOX_RECORDER,
    ).forEach { requested ->
      val selection = selectSafeActivityLaunch(requested)
      assertEquals(requested, selection.launchIntent)
    }
  }

  @Test
  fun `launcher request resolution uses the safe selection boundary`() {
    val body = functionBody("private fun resolveLaunchRequest")
    assertTrue(body.contains("selectSafeActivityLaunch("))
    assertTrue(body.contains("safeSelection.launchIntent"))
    assertTrue(body.contains("gateEntryId = null"))
    assertFalse(body.contains("getStringExtra(EXTRA_GATE_ENTRY_ID)"))
  }

  @Test
  fun `widget launch intent is an explicit app activity without clear task`() {
    val body = functionBody("fun intentForWidget")

    assertTrue(body.contains("ComponentName(context.packageName"))
    assertTrue(body.contains("NanoflowTwaLauncherActivity::class.java.name"))
    assertTrue(body.contains("setPackage(context.packageName)"))
    assertTrue(body.contains("Intent.FLAG_ACTIVITY_NEW_TASK"))
    assertFalse(body.contains("Intent.FLAG_ACTIVITY_CLEAR_TASK"))
    assertTrue(body.contains("nanoflow-widget://launch/"))
  }

  @Test
  fun `onNewIntent retires the previous generation before relaunching`() {
    val body = functionBody("override fun onNewIntent")
    val retireIndex = body.indexOf("retireGeneration()")
    val launchIndex = body.indexOf("launchFromCurrentIntent()")

    assertTrue(retireIndex >= 0, "onNewIntent must retire the previous generation")
    assertTrue(launchIndex > retireIndex, "the previous generation must retire before relaunch")
  }

  private fun functionBody(signature: String): String {
    val signatureIndex = source.indexOf(signature)
    check(signatureIndex >= 0) { "Missing function signature: $signature" }
    val openBrace = source.indexOf('{', signatureIndex)
    check(openBrace >= 0) { "Missing function body: $signature" }

    var depth = 0
    var index = openBrace
    var state = ScanState.CODE
    while (index < source.length) {
      val current = source[index]
      val next = source.getOrNull(index + 1)
      when (state) {
        ScanState.CODE -> when {
          current == '/' && next == '/' -> {
            state = ScanState.LINE_COMMENT
            index += 1
          }
          current == '/' && next == '*' -> {
            state = ScanState.BLOCK_COMMENT
            index += 1
          }
          current == '"' -> state = ScanState.STRING
          current == '\'' -> state = ScanState.CHAR
          current == '{' -> depth += 1
          current == '}' -> {
            depth -= 1
            if (depth == 0) {
              return source.substring(openBrace + 1, index)
            }
          }
        }
        ScanState.LINE_COMMENT -> if (current == '\n') state = ScanState.CODE
        ScanState.BLOCK_COMMENT -> if (current == '*' && next == '/') {
          state = ScanState.CODE
          index += 1
        }
        ScanState.STRING -> when {
          current == '\\' -> index += 1
          current == '"' -> state = ScanState.CODE
        }
        ScanState.CHAR -> when {
          current == '\\' -> index += 1
          current == '\'' -> state = ScanState.CODE
        }
      }
      index += 1
    }

    error("Unterminated function body: $signature")
  }

  private enum class ScanState {
    CODE,
    LINE_COMMENT,
    BLOCK_COMMENT,
    STRING,
    CHAR,
  }
}
