package app.nanoflow.host

import android.content.Context
import android.content.DialogInterface
import android.content.Intent
import android.net.Uri
import android.os.Looper
import androidx.datastore.preferences.core.edit
import androidx.test.core.app.ApplicationProvider
import com.google.androidbrowserhelper.trusted.LauncherActivity
import com.google.androidbrowserhelper.trusted.TwaLauncher
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import java.nio.file.Files
import java.nio.file.Path
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNotEquals
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.shadows.ShadowAlertDialog
import org.robolectric.shadows.ShadowLog
import org.robolectric.shadows.ShadowToast

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class NanoflowTwaLauncherActivityContractTest {
  private val syntheticBootstrapTicket = "v1.AAAAAAAAAAAAAAAA.BBBBBBBBBBBBBBBBBBBBBBBB"
  private val syntheticBootstrapNonce = "44444444-4444-4444-8444-444444444444"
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
    ShadowLog.clear()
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
      val logs = ShadowLog.getLogsForTag("NanoFlowWidget")
      val prepareFailed = assertNotNull(
        logs.lastOrNull { it.msg.contains("\"event\":\"widget_twa_launch_prepare_failed\"") },
        "ticket failure must emit an explicit preparation failure event",
      )
      assertTrue(prepareFailed.msg.contains("\"errorType\":\"NanoflowWidgetBootstrapTicketUnavailable\""))
      assertTrue(prepareFailed.msg.contains("\"failureBoundary\":\"bootstrap-ticket-unavailable\""))
      assertTrue(prepareFailed.msg.contains("\"reason\":\"$TICKET_REASON_READ\""))
      assertTrue(
        logs.none { it.msg.contains("\"event\":\"widget_twa_launch_started\"") },
        "ticket failure must not fall through to a plain workspace TWA launch",
      )
    } finally {
      NanoflowTwaLauncherActivity.resetLaunchTestState()
    }
  }

  @Test
  fun `owner recovery failure opens explicit rebind dialog without finishing`() {
    val context = ApplicationProvider.getApplicationContext<Context>()
    ShadowLog.clear()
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
      val ownerLogs = ShadowLog.getLogsForTag("NanoFlowWidget")
      val ownerFailure = assertNotNull(
        ownerLogs.lastOrNull { it.msg.contains("\"event\":\"widget_twa_launch_prepare_failed\"") },
        "owner recovery failure must emit an explicit preparation failure event",
      )
      assertTrue(ownerFailure.msg.contains("\"failureBoundary\":\"owner-recovery-required\""))
      assertTrue(
        ownerLogs.none { it.msg.contains("\"event\":\"widget_twa_launch_started\"") },
        "owner recovery failure must not start a bootstrap TWA launch",
      )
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

  @Test
  fun `fresh owner selection persists the register phase for continuation`() = runBlocking {
    val context = ApplicationProvider.getApplicationContext<Context>()
    val securePreferences = context.getSharedPreferences(
      "nanoflow-widget-owner-continuation-test",
      Context.MODE_PRIVATE,
    )
    val store = NanoflowWidgetStore(context, securePreferences)
    context.widgetDataStore.edit { it.clear() }
    securePreferences.edit().clear().commit()
    try {
      val identity = store.ensureDeviceIdentity()
      val nowMs = 10_000L
      val appWidgetId = 342
      val prepared = store.ownerBinding.prepare(appWidgetId, identity, null, nowMs)
      val contextPending = assertNotNull(
        (prepared as NanoflowWidgetOwnerPreparation.Ready).state.pending,
      )
      val scope = NanoflowWidgetOwnerScope(
        installationId = identity.installationId,
        deviceId = identity.deviceId,
        hostInstanceId = appWidgetId.toString(),
      )
      val owner = "66666666-6666-4666-8666-666666666666"
      assertTrue(store.ownerBinding.select(
        WidgetOwnerContextPayload(
          installationId = identity.installationId,
          deviceId = identity.deviceId,
          hostInstanceId = appWidgetId.toString(),
          bootstrapNonce = contextPending.nonce,
          ownerUserId = owner,
          instanceId = null,
        ),
        scope,
        nowMs,
      ))

      val selected = store.ownerBinding.prepare(appWidgetId, identity, null, nowMs)
      val registerPending = assertNotNull(
        (selected as NanoflowWidgetOwnerPreparation.Ready).state.pending,
      )
      assertEquals(NanoflowWidgetOwnerStage.REGISTER_PENDING, registerPending.stage)
      assertEquals(owner, registerPending.ownerUserId)
      assertNotNull(registerPending.instanceId)
      val pendingBootstrap = assertNotNull(store.readPendingBootstrap(appWidgetId))
      assertEquals(registerPending.nonce, pendingBootstrap.nonce)
      assertEquals(registerPending.issuedAtMs, pendingBootstrap.issuedAtMs)

      val rawState = assertNotNull(context.widgetDataStore.data.first()[ownerIdentityKey(appWidgetId)])
      val decoded = assertNotNull(NanoflowWidgetOwnerIdentity.decode(rawState, scope))
      assertEquals(
        registerPending.nonce,
        verifiedOwnerContextContinuationNonce(
          ownerState = decoded,
          pendingBootstrap = pendingBootstrap,
          expectedNonce = registerPending.nonce,
          nowMs = nowMs,
        ),
      )
      assertEquals(NanoflowWidgetOwnerStage.OWNER_CONTEXT_PENDING, decoded.lastSuperseded?.stage)
      assertEquals(contextPending.nonce, decoded.lastSuperseded?.nonce)
    } finally {
      context.widgetDataStore.edit { it.clear() }
      securePreferences.edit().clear().commit()
    }
  }

  @Test
  fun `owner context continuation requires durable pending owner stage and nonce`() {
    val installation = "11111111-1111-4111-8111-111111111111"
    val device = "22222222-2222-4222-8222-222222222222"
    val owner = "66666666-6666-4666-8666-666666666666"
    val instance = "33333333-3333-4333-8333-333333333333"
    val contextNonce = "44444444-4444-4444-8444-444444444444"
    val finalNonce = "55555555-5555-4555-8555-555555555555"
    val issuedAtMs = 10_000L
    val expiresAtMs = issuedAtMs + NanoflowWidgetOwnerIdentity.ATTEMPT_TTL_MS
    val scope = NanoflowWidgetOwnerScope(installation, device, "342")
    val state = NanoflowWidgetOwnerIdentityState(
      scope = scope,
      instances = listOf(NanoflowWidgetOwnerInstance(owner, instance)),
      pending = NanoflowWidgetOwnerAttempt(
        nonce = finalNonce,
        issuedAtMs = issuedAtMs,
        expiresAtMs = expiresAtMs,
        stage = NanoflowWidgetOwnerStage.REGISTER_PENDING,
        ownerUserId = owner,
        instanceId = instance,
      ),
    )
    val pending = PendingBootstrapState(finalNonce, issuedAtMs, requestedPushToken = null)

    assertEquals(finalNonce, verifiedOwnerContextContinuationNonce(state, pending, finalNonce, issuedAtMs))
    assertNull(verifiedOwnerContextContinuationNonce(null, pending, finalNonce, issuedAtMs))
    assertNull(verifiedOwnerContextContinuationNonce(state, pending, contextNonce, issuedAtMs))
    assertNull(
      verifiedOwnerContextContinuationNonce(
        state,
        pending.copy(issuedAtMs = issuedAtMs + 1L),
        finalNonce,
        issuedAtMs,
      ),
    )
    assertNull(NanoflowWidgetOwnerIdentity.decode("{corrupt", scope))
    assertNull(
      verifiedOwnerContextContinuationNonce(
        state,
        pending.copy(nonce = contextNonce),
        finalNonce,
        issuedAtMs,
      ),
    )
    assertNull(
      verifiedOwnerContextContinuationNonce(
        state,
        pending,
        finalNonce,
        expiresAtMs,
      ),
    )
    assertNull(
      verifiedOwnerContextContinuationNonce(
        state.copy(
          pending = state.pending?.copy(
            stage = NanoflowWidgetOwnerStage.OWNER_CONTEXT_PENDING,
            ownerUserId = null,
            instanceId = null,
          ),
        ),
        pending.copy(nonce = contextNonce),
        contextNonce,
        issuedAtMs,
      ),
    )

    assertFalse(source.contains("ownerContextContinuations"))
    assertFalse(source.contains("issueOwnerContextContinuation"))
    assertFalse(source.contains("getBooleanExtra"))
    assertFalse(source.contains("\"extra.OWNER_CONTEXT_CONTINUATION\""))
    assertTrue(source.contains("NanoflowWidgetOwnerIdentity.decode(rawOwnerState, scope) ?: return null"))
    val intent = functionBody("internal suspend fun intentForOwnerContextContinuation")
    assertTrue(intent.contains("resolveOwnerContextContinuationNonce("))
    assertTrue(intent.contains("EXTRA_OWNER_CONTEXT_CONTINUATION_NONCE"))
    assertFalse(intent.contains("issueOwnerContextContinuation"))

    val resolve = functionBody("private fun resolveLaunchRequest")
    assertTrue(resolve.contains("getStringExtra(EXTRA_OWNER_CONTEXT_CONTINUATION_NONCE)"))
    val build = functionBody("private suspend fun buildWidgetLaunchUri")
    val continuationIndex = build.indexOf("resolveOwnerContextContinuationNonce(")
    val bridgeIndex = build.indexOf("buildBridgeContext(request.appWidgetId)")
    val launchIndex = build.indexOf("NanoflowBootstrapContract.buildLaunchUri(")
    assertTrue(continuationIndex >= 0, "continuation must validate durable owner prefs")
    assertTrue(build.contains("Widget owner context continuation is no longer current"))
    assertTrue(bridgeIndex > continuationIndex, "continuation must reuse owner prefs through buildBridgeContext")
    assertTrue(launchIndex > bridgeIndex, "continuation must build a bootstrap URI rather than an ordinary URL")
  }

  @Test
  fun `ordinary workspace launch retains the default ABH TWA session`() {
    val ordinaryUri = NanoflowBootstrapContract.buildLaunchUri(
      entrySource = NanoFlowEntrySource.TWA,
      launchIntent = NanoFlowLaunchIntent.OPEN_WORKSPACE,
      bridgeContext = null,
    )
    val plan = resolveTwaLaunchPolicy(ordinaryUri)
    assertEquals(TwaLaunchSessionPolicy.DEFAULT_WORKSPACE, plan.sessionPolicy)
    assertEquals(null, plan.sessionId)

    val telemetry = telemetryFieldsFor(ordinaryUri)
    assertEquals("default-workspace", telemetry["twaSessionPolicy"])
    assertEquals(false, telemetry["bootstrapSession"])
    assertEquals(false, telemetry["bootstrapLaunch"])
    assertEquals(false, telemetry["bootstrapTicketPresent"])

    val createTwaLauncher = functionBody("override fun createTwaLauncher")
    assertTrue(createTwaLauncher.contains("super.createTwaLauncher()"))
    assertTrue(createTwaLauncher.contains("resolveTwaLaunchPolicy"))
    assertTrue(createTwaLauncher.contains("policy.sessionId ?: return super.createTwaLauncher()"))
  }

  @Test
  fun `bootstrap launch uses a fixed isolated TWA session distinct from the ABH default`() {
    val launchUri = bootstrapLaunchUri()
    val summary = NanoflowBootstrapContract.summarizeLaunchUri(launchUri)
    assertTrue(summary.isBootstrap)
    assertTrue(summary.hasBootstrapTicket)
    assertTrue(summary.hasCacheBust)
    assertTrue(summary.hasServiceWorkerBypass)
    assertEquals(NanoflowBootstrapContract.PHASE_OWNER_CONTEXT, summary.bootstrapPhase)
    assertEquals("/projects", summary.routePath)

    val plan = resolveTwaLaunchPolicy(launchUri)
    assertEquals(TwaLaunchSessionPolicy.ISOLATED_BOOTSTRAP, plan.sessionPolicy)
    assertEquals(0x4E460002, BOOTSTRAP_TWA_SESSION_ID)
    assertNotEquals(96375, BOOTSTRAP_TWA_SESSION_ID)
    assertNotEquals(0x4E460001, BOOTSTRAP_TWA_SESSION_ID, "B2 must not reuse the B1 bootstrap session")
    assertEquals(BOOTSTRAP_TWA_SESSION_ID, plan.sessionId)

    val createTwaLauncher = functionBody("override fun createTwaLauncher")
    assertTrue(createTwaLauncher.contains("TwaLauncher(this, null, sessionId"))
    assertTrue(createTwaLauncher.contains("SharedPreferencesTokenStore(this)"))
    assertTrue(source.contains("internal const val BOOTSTRAP_TWA_SESSION_ID"))
  }

  @Test
  fun `bootstrap retry reuses the fixed isolated session without random allocation`() {
    val firstLaunch = bootstrapLaunchUri()
    val sameAttemptRetry = bootstrapLaunchUri()
    val nextAttempt = bootstrapLaunchUri(
      ticketId = "77777777-7777-4777-8777-777777777777",
      nonce = "88888888-8888-4888-8888-888888888888",
    )
    assertNotEquals(firstLaunch, nextAttempt)

    // Fixed reuse bounds Chrome tab creation. B2 uses a distinct session id so retries
    // reuse the minimal bootstrap island instead of a B1 tab that loaded the full workspace.
    listOf(firstLaunch, sameAttemptRetry, nextAttempt).forEach { uri ->
      val plan = resolveTwaLaunchPolicy(uri)
      assertEquals(TwaLaunchSessionPolicy.ISOLATED_BOOTSTRAP, plan.sessionPolicy)
      assertEquals(BOOTSTRAP_TWA_SESSION_ID, plan.sessionId)
    }

    val createTwaLauncher = functionBody("override fun createTwaLauncher")
    val policy = functionBody("internal fun resolveTwaLaunchPolicy")
    assertTrue(createTwaLauncher.contains("resolveTwaLaunchPolicy(launchUri)"))
    assertTrue(policy.contains("BOOTSTRAP_TWA_SESSION_ID"))
    listOf("Random", "UUID", "nanoTime", "currentTimeMillis").forEach { forbidden ->
      assertFalse(createTwaLauncher.contains(forbidden), "createTwaLauncher must not allocate a random session id")
      assertFalse(policy.contains(forbidden), "retry policy must reuse one fixed bootstrap session id")
    }
  }

  @Test
  fun `lifecycle evaluates bootstrap session only after prepared URL and does not reuse cached launcher`() {
    val context = ApplicationProvider.getApplicationContext<Context>()
    val bootstrapIntent = NanoflowTwaLauncherActivity.intentForWidget(
      context,
      342,
      NanoFlowLaunchIntent.OPEN_WORKSPACE,
    )
    val ordinaryIntent = NanoflowTwaLauncherActivity.intentForWidget(
      context,
      343,
      NanoFlowLaunchIntent.OPEN_WORKSPACE,
    )
    val bootstrapUri = bootstrapLaunchUri()
    val ordinaryUri = NanoflowBootstrapContract.buildLaunchUri(
      entrySource = NanoFlowEntrySource.TWA,
      launchIntent = NanoFlowLaunchIntent.OPEN_WORKSPACE,
      bridgeContext = null,
    )
    val preparationGate = CountDownLatch(1)
    NanoflowTwaLauncherActivity.widgetLaunchUriBuilderForTest = { _, appWidgetId, _, _, _, _, _ ->
      if (appWidgetId == 342) {
        assertTrue(preparationGate.await(3, TimeUnit.SECONDS), "bootstrap preparation gate timed out")
        bootstrapUri
      } else {
        ordinaryUri
      }
    }
    try {
      val controller = Robolectric.buildActivity(
        NanoflowTwaLauncherActivity::class.java,
        bootstrapIntent,
      ).setup()
      val activity = controller.get()

      // super.onCreate() must not construct a default launcher while preparation is still pending.
      assertTrue(readTwaLauncher(activity) == null)
      assertTrue(readCachedLaunchUri(activity) == null)

      preparationGate.countDown()
      val bootstrapLauncher = awaitTwaLauncher(activity, previous = null, expectedSessionId = BOOTSTRAP_TWA_SESSION_ID)
      assertNotEquals(96375, sessionIdOf(bootstrapLauncher))

      // onNewIntent must evaluate the new prepared URL rather than retaining the prior launcher.
      deliverNewIntent(activity, ordinaryIntent)
      val workspaceLauncher = awaitTwaLauncher(
        activity,
        previous = bootstrapLauncher,
        expectedSessionId = 96375,
      )
      assertNotEquals(workspaceLauncher, bootstrapLauncher)

      deliverNewIntent(activity, bootstrapIntent)
      val secondBootstrapLauncher = awaitTwaLauncher(
        activity,
        previous = workspaceLauncher,
        expectedSessionId = BOOTSTRAP_TWA_SESSION_ID,
      )
      assertNotEquals(secondBootstrapLauncher, workspaceLauncher)

      deliverNewIntent(activity, bootstrapIntent)
      val retryLauncher = awaitTwaLauncher(
        activity,
        previous = secondBootstrapLauncher,
        expectedSessionId = BOOTSTRAP_TWA_SESSION_ID,
      )
      assertEquals(BOOTSTRAP_TWA_SESSION_ID, sessionIdOf(retryLauncher))
      controller.destroy()
    } finally {
      NanoflowTwaLauncherActivity.resetLaunchTestState()
    }
  }

  @Test
  fun `launcher telemetry records session policy and URL classifications without URL or ticket values`() {
    val launchUri = bootstrapLaunchUri()
    val telemetry = telemetryFieldsFor(launchUri)
    assertEquals("isolated-bootstrap", telemetry["twaSessionPolicy"])
    assertEquals(true, telemetry["bootstrapSession"])
    assertEquals(true, telemetry["bootstrapLaunch"])
    assertEquals(true, telemetry["bootstrapTicketPresent"])
    assertEquals(true, telemetry["cacheBustPresent"])
    assertEquals(true, telemetry["serviceWorkerBypassPresent"])
    assertEquals(NanoflowBootstrapContract.PHASE_OWNER_CONTEXT, telemetry["bootstrapPhase"])
    assertEquals("/projects", telemetry["launchPath"])

    val serialized = telemetry.toString()
    listOf(
      syntheticBootstrapTicket,
      syntheticBootstrapNonce,
      "55555555-5555-4555-8555-555555555555",
      "66666666-6666-4666-8666-666666666666",
      "synthetic-device-secret",
      "synthetic-push-token",
      launchUri.toString(),
      "widgetBootstrapTicket",
      "widgetBootstrapNonce",
      "widgetBootstrapReturnUri",
      "ngsw-bypass",
      "ts=",
      "https://",
    ).forEach { forbidden ->
      assertFalse(serialized.contains(forbidden), "telemetry must not serialize URL or credential material: $forbidden")
    }

    val wired = functionBody("private fun buildLaunchTelemetryFields")
    assertTrue(wired.contains("buildTwaLaunchTelemetryFields("))
    val body = functionBody("internal fun buildTwaLaunchTelemetryFields")
    listOf(
      "twaSessionPolicy",
      "bootstrapSession",
      "bootstrapLaunch",
      "bootstrapTicketPresent",
      "cacheBustPresent",
      "serviceWorkerBypassPresent",
      "bootstrapPhase",
    ).forEach { field ->
      assertTrue(body.contains("\"$field\""), "telemetry must expose safe classification field $field")
    }
    listOf(
      "launchUrl.toString",
      "launchUrl.encodedQuery",
      "launchUrl.fragment",
      "widgetBootstrapTicket",
      "widgetBootstrapNonce",
      "widgetBootstrapReturnUri",
    ).forEach { forbidden ->
      assertFalse(body.contains(forbidden), "telemetry must not serialize URL or credential material: $forbidden")
    }
  }

  private fun deliverNewIntent(activity: NanoflowTwaLauncherActivity, intent: Intent) {
    val method = NanoflowTwaLauncherActivity::class.java.getDeclaredMethod(
      "onNewIntent",
      Intent::class.java,
    )
    method.isAccessible = true
    method.invoke(activity, intent)
  }
  private fun readCachedLaunchUri(activity: NanoflowTwaLauncherActivity): Uri? {
    val field = NanoflowTwaLauncherActivity::class.java.getDeclaredField("cachedLaunchUri")
    field.isAccessible = true
    return field.get(activity) as Uri?
  }

  // Pinned ABH 2.5.0 keeps the last launcher in this field; the lifecycle test verifies the actual constructed session id.
  private fun readTwaLauncher(activity: NanoflowTwaLauncherActivity): TwaLauncher? {
    val field = LauncherActivity::class.java.getDeclaredField("mTwaLauncher")
    field.isAccessible = true
    return field.get(activity) as TwaLauncher?
  }

  private fun awaitTwaLauncher(
    activity: NanoflowTwaLauncherActivity,
    previous: TwaLauncher?,
    expectedSessionId: Int,
  ): TwaLauncher {
    val deadlineNanos = System.nanoTime() + 3_000_000_000L
    while (System.nanoTime() < deadlineNanos) {
      shadowOf(Looper.getMainLooper()).idle()
      val current = readTwaLauncher(activity)
      if (current != null && current !== previous && sessionIdOf(current) == expectedSessionId) {
        return current
      }
      Thread.sleep(10)
    }
    val currentSessionId = readTwaLauncher(activity)?.let(::sessionIdOf)
    error("Timed out waiting for TWA launcher session $expectedSessionId (current=$currentSessionId)")
  }

  private fun sessionIdOf(launcher: TwaLauncher): Int {
    val field = TwaLauncher::class.java.getDeclaredField("mSessionId")
    field.isAccessible = true
    return field.getInt(launcher)
  }
  private fun bootstrapLaunchUri(
    ticketId: String = "55555555-5555-4555-8555-555555555555",
    nonce: String = syntheticBootstrapNonce,
  ): Uri = NanoflowBootstrapContract.buildLaunchUri(
    entrySource = NanoFlowEntrySource.WIDGET,
    launchIntent = NanoFlowLaunchIntent.OPEN_WORKSPACE,
    bridgeContext = WidgetBridgeContext(
      installationId = "11111111-1111-4111-8111-111111111111",
      deviceId = "22222222-2222-4222-8222-222222222222",
      deviceSecret = "synthetic-device-secret",
      clientVersion = "android-widget/test",
      instanceId = "33333333-3333-4333-8333-333333333333",
      hostInstanceId = "342",
      bootstrapNonce = nonce,
      sizeBucket = "2x2",
      pendingPushToken = "synthetic-push-token",
      bootstrapPhase = NanoflowBootstrapContract.PHASE_OWNER_CONTEXT,
      originOwnerUserId = "66666666-6666-4666-8666-666666666666",
      bootstrapTicket = syntheticBootstrapTicket,
      bootstrapTicketId = ticketId,
    ),
    routeUrl = null,
    gateEntryId = null,
  )

  private fun telemetryFieldsFor(launchUri: Uri): Map<String, Any?> =
    buildTwaLaunchTelemetryFields(
      launchUrl = launchUri,
      appWidgetId = 342,
      entrySource = NanoFlowEntrySource.WIDGET,
      launchIntent = NanoFlowLaunchIntent.OPEN_WORKSPACE,
      providerPackage = "com.android.chrome",
      providerLaunchMode = "trusted-web-activity",
    )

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
