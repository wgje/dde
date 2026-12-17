package app.nanoflow.host

import android.appwidget.AppWidgetManager
import android.appwidget.AppWidgetProviderInfo
import android.content.ComponentName
import android.content.Context
import android.widget.RemoteViews
import android.widget.TextView
import androidx.datastore.preferences.core.edit
import androidx.test.core.app.ApplicationProvider
import java.nio.file.Files
import java.nio.file.Path
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.async
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlin.coroutines.EmptyCoroutineContext
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertTrue
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.shadows.ShadowAppWidgetManager

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class NanoflowWidgetBootstrapActivityContractTest {
  private val source: String by lazy {
    val candidates = listOf(
      Path.of("src/main/java/app/nanoflow/host/NanoflowWidgetBootstrapActivity.kt"),
      Path.of("app/src/main/java/app/nanoflow/host/NanoflowWidgetBootstrapActivity.kt"),
      Path.of("android/app/src/main/java/app/nanoflow/host/NanoflowWidgetBootstrapActivity.kt"),
    )
    val sourcePath = candidates.firstOrNull(Files::exists)
      ?: error("NanoflowWidgetBootstrapActivity.kt was not found from ${Path.of("").toAbsolutePath()}")
    sourcePath.toFile().readText()
  }
  private val coordinatorSource: String by lazy {
    val candidates = listOf(
      Path.of("src/main/java/app/nanoflow/host/NanoflowWidgetBootstrapCoordinator.kt"),
      Path.of("app/src/main/java/app/nanoflow/host/NanoflowWidgetBootstrapCoordinator.kt"),
      Path.of("android/app/src/main/java/app/nanoflow/host/NanoflowWidgetBootstrapCoordinator.kt"),
    )
    val sourcePath = candidates.firstOrNull(Files::exists)
      ?: error("NanoflowWidgetBootstrapCoordinator.kt was not found from ${Path.of("").toAbsolutePath()}")
    sourcePath.toFile().readText()
  }

  @Test
  fun `bootstrap Activity never blocks or consumes persistence directly`() {
    assertFalse(source.contains("import kotlinx.coroutines.runBlocking"))
    assertFalse(Regex("""\brunBlocking\s*\{""").containsMatchIn(source))
    assertFalse(source.contains("consumeBootstrapUri"))
  }

  @Test
  fun `Activity attaches an owner before submitting its first callback`() {
    val onCreateBody = functionBody("override fun onCreate")
    val attachIndex = onCreateBody.indexOf("NanoflowWidgetBootstrapProcessCoordinator.attach(")
    val dispatchIndex = onCreateBody.indexOf("handleBootstrapIntent(intent)")

    assertTrue(attachIndex >= 0, "onCreate must attach an Activity owner")
    assertTrue(dispatchIndex > attachIndex, "owner attachment must precede initial callback submission")
  }

  @Test
  fun `callback handler only submits immutable callback data`() {
    val body = functionBody("private fun handleBootstrapIntent")

    assertTrue(body.contains("NanoflowWidgetBootstrapProcessCoordinator.submit("))
    assertTrue(body.contains("intent?.data"))
    assertFalse(body.contains("NanoflowWidgetRepository"))
    assertFalse(body.contains("consumeBootstrapUri"))
  }

  @Test
  fun `accepted callback owns no repository network or blocking work`() {
    val body = functionBody("private fun handleAcceptedBootstrap")

    assertFalse(source.contains("runBlocking"))
    assertFalse(body.contains("NanoflowWidgetRepository"))
    assertFalse(source.contains("refreshInstalledWidgets"))
    assertFalse(source.contains("refreshAllWidgets"))
    assertFalse(source.contains("BOOTSTRAP_INLINE_REFRESH_TIMEOUT_MS"))
    assertFalse(source.contains("10_000"))
    assertFalse(source.contains("nanoflow_widget_bootstrap_refresh_delayed_toast"))
    assertTrue(body.contains("renderAcceptedBootstrapWidgetOnly("))
    assertTrue(body.contains("completeAcceptedBootstrap("))
  }

  @Test
  fun `accepted bootstrap render seam is cache-only`() {
    val body = functionBody("internal suspend fun renderAcceptedBootstrapWidgetOnly")

    assertTrue(body.contains("issueFocusHintRenderTicket(id)"))
    assertTrue(body.contains("commitIfCurrent = renderTicket::commitIfCurrent"))
    assertTrue(body.contains("NanoflowWidgetReceiver.renderAndApplyWidget("))
    assertFalse(body.contains("refreshInstalledWidgets"))
    assertFalse(body.contains("refreshAllWidgets"))
    assertFalse(body.contains("consumeBootstrapUri"))
    assertFalse(body.contains("runBlocking"))
  }

  @Test
  fun `accepted bootstrap leaves refresh scheduling to durable consumption`() {
    assertFalse(source.contains("NanoflowWidgetTargetedRefresh"), "the Activity must not own the durable refresh handoff")
    assertFalse(source.contains("enqueueFollowUp"))
    assertFalse(source.contains("enqueueTargeted"))
  }

  @Test
  fun `owner selected outcome stays unaccepted and carries the exact widget id`() = runBlocking {
    val outcomes = Channel<NanoflowWidgetBootstrapOutcome>(Channel.UNLIMITED)
    val coordinator = NanoflowWidgetBootstrapCoordinator<String>(
      scope = this,
      processingContext = EmptyCoroutineContext,
      deliveryContext = EmptyCoroutineContext,
      fingerprint = { it },
      consume = { NanoflowWidgetBootstrapConsumption.ownerSelected(342) },
    )
    val owner = coordinator.attach { outcomes.trySend(it).getOrThrow() }
    coordinator.submit(owner, "owner-context")

    val outcome = outcomes.receive() as NanoflowWidgetBootstrapOutcome.Completed
    assertFalse(outcome.accepted)
    assertTrue(outcome.ownerSelected)
    assertFalse(outcome.ownerRecoveryRequired)
    assertEquals(342, outcome.appWidgetId)
  }

  @Test
  fun `owner outcome resumes the durable continuation before explicit recovery`() {
    val body = functionBody("private fun handleBootstrapOutcome")
    assertTrue(body.contains("outcome.ownerSelected"))
    assertTrue(body.contains("relaunchOwnerContinuation(outcome.appWidgetId)"))
    assertTrue(body.contains("outcome.ownerRecoveryRequired"))
    assertTrue(body.contains("relaunchOwnerRecoveryContinuation(outcome.appWidgetId)"))

    val continuation = functionBody("private fun relaunchOwnerContinuation")
    assertTrue(continuation.contains("intentForOwnerContextContinuation("))
    assertFalse(continuation.contains("intentForWidget("))

    val recovery = functionBody("private fun relaunchOwnerRecoveryContinuation")
    assertTrue(recovery.contains("attemptOwnerRecoveryLaunch("))
    assertTrue(recovery.contains("intentForWidget("))
    assertTrue(recovery.contains("NanoFlowLaunchIntent.OPEN_WORKSPACE"))
  }

  @Test
  fun `owner recovery launch failure reports and always finishes`() {
    val events = mutableListOf<String>()
    attemptOwnerRecoveryLaunch(
      launch = {
        events += "launch"
        error("launcher unavailable")
      },
      finish = {
        events += "finish"
        error("finish failed")
      },
      reportFailure = { step, _ ->
        events += "report-$step"
        error("reporter failed")
      },
    )

    assertEquals(
      listOf(
        "launch",
        "report-owner-recovery-launch",
        "finish",
        "report-finish",
      ),
      events,
    )
  }

  @Test
  fun `deferred accepted bootstrap render cannot publish after owner binding changes`() = runBlocking {
    val context = ApplicationProvider.getApplicationContext<Context>()
    val securePreferences = context.getSharedPreferences(
      "nanoflow-widget-accepted-render-test",
      Context.MODE_PRIVATE,
    )
    context.widgetDataStore.edit { it.clear() }
    securePreferences.edit().clear().commit()
    val store = NanoflowWidgetStore(context, securePreferences)
    val appWidgetId = 313
    val appWidgetManager = AppWidgetManager.getInstance(context)
    val shadowAppWidgetManager = shadowOf(appWidgetManager)
    val providerInfo = AppWidgetProviderInfo().apply {
      provider = ComponentName(context, NanoflowWidgetReceiver::class.java)
    }
    shadowAppWidgetManager.addBoundWidget(appWidgetId, providerInfo)
    val sentinelTitle = "accepted-bootstrap-owner-a"
    appWidgetManager.updateAppWidget(
      appWidgetId,
      RemoteViews(context.packageName, R.layout.nano_widget_compact).apply {
        setTextViewText(R.id.nano_widget_title, sentinelTitle)
      },
    )
    assertEquals(
      sentinelTitle,
      assertNotNull(
        assertNotNull(shadowAppWidgetManager.getViewFor(appWidgetId))
          .findViewById<TextView>(R.id.nano_widget_title),
      ).text.toString(),
    )

    val ticketIssued = CompletableDeferred<Unit>()
    val releaseRender = CompletableDeferred<Unit>()
    acceptedBootstrapStoreFactoryForTest = { store }
    acceptedBootstrapRenderGateForTest = {
      ticketIssued.complete(Unit)
      releaseRender.await()
    }
    try {
      val identity = store.ensureDeviceIdentity()
      seedActiveOwnerBinding(
        store = store,
        identity = identity,
        appWidgetId = appWidgetId,
        ownerUserId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        generation = 1,
        entryUrl = "./#/projects",
      )
      val render = async { renderAcceptedBootstrapWidgetOnly(context, appWidgetId) }

      withTimeout(5_000L) { ticketIssued.await() }
      seedActiveOwnerBinding(
        store = store,
        identity = identity,
        appWidgetId = appWidgetId,
        ownerUserId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
        generation = 2,
        entryUrl = "./#/projects",
      )
      releaseRender.complete(Unit)

      assertFalse(render.await(), "a stale accepted render ticket must not publish after owner change")
      assertEquals(
        sentinelTitle,
        assertNotNull(
          assertNotNull(shadowAppWidgetManager.getViewFor(appWidgetId))
            .findViewById<TextView>(R.id.nano_widget_title),
        ).text.toString(),
      )
    } finally {
      releaseRender.complete(Unit)
      acceptedBootstrapRenderGateForTest = null
      acceptedBootstrapStoreFactoryForTest = null
      context.widgetDataStore.edit { it.clear() }
      securePreferences.edit().clear().commit()
      ShadowAppWidgetManager.reset()
    }
  }

  @Test
  fun `accepted binding schedules its first refresh from durable consumption`() {
    val consumeIndex = coordinatorSource.indexOf("repository.consumeBootstrapUri(uri)")
    val acceptedIndex = coordinatorSource.indexOf("if (consumption.accepted)")
    val enqueueIndex = coordinatorSource.indexOf(
      "enqueueAcceptedBootstrapRefresh(\n            appContext,\n            consumption.appWidgetId,\n            consumption.bindingGeneration,",
    )

    assertTrue(consumeIndex >= 0, "consumption must own the scheduling handoff")
    assertTrue(acceptedIndex > consumeIndex, "only an accepted binding may schedule a refresh")
    assertTrue(enqueueIndex > acceptedIndex, "refresh scheduling must follow the committed binding")
  }

  @Test
  fun `accepted completion renders then schedules home and finishes in order`() {
    assertTrue(source.contains("internal suspend fun completeAcceptedBootstrap("))
    val body = functionBody("internal suspend fun completeAcceptedBootstrap")
    val renderIndex = body.indexOf("step = \"render-only\"")
    val periodicIndex = body.indexOf("step = \"periodic-refresh-sync\"")
    val homeIndex = body.indexOf("step = \"home-launch\"")
    val finallyIndex = body.indexOf("finally")
    val finishIndex = body.indexOf("finish()")
    val finishCatchIndex = body.indexOf("catch (error: Throwable)", finishIndex)
    val finishReportIndex = body.indexOf("runCatching { reportFailure(\"finish\", error) }", finishCatchIndex)
    val cancelIndex = functionBody("override fun onDestroy").indexOf("bootstrapScope.cancel()")

    assertTrue(renderIndex >= 0, "the cache-only render seam must be attempted first")
    assertTrue(periodicIndex > renderIndex, "periodic synchronization must follow render-only")
    assertTrue(homeIndex > periodicIndex, "HOME launch must follow periodic synchronization")
    assertTrue(finallyIndex > homeIndex, "finish must be owned by a final completion boundary")
    assertTrue(finishIndex > finallyIndex, "finish must run from finally")
    assertTrue(finishCatchIndex > finishIndex, "finish failure must be caught inside finally")
    assertTrue(finishReportIndex > finishCatchIndex, "finish failure reporting must not escape")
    assertTrue(body.windowed("finish()".length).count { it == "finish()" } == 1)
    assertTrue(cancelIndex >= 0, "Activity destruction must cancel the async completion scope")
  }

  @Test
  fun `accepted completion isolates each step and failure reporting`() {
    assertTrue(source.contains("private suspend inline fun attemptBootstrapCompletionStep("))
    val body = functionBody("private suspend inline fun attemptBootstrapCompletionStep")

    assertTrue(body.contains("try"))
    assertTrue(body.contains("action()"))
    assertTrue(body.contains("catch (cancelled: CancellationException)"))
    assertTrue(body.contains("catch (error: Throwable)"))
    assertTrue(body.contains("runCatching { reportFailure(step, error) }"))
  }

  @Test
  fun `accepted completion continues when every step and reporter fails`() {
    val events = mutableListOf<String>()
    var finishCount = 0

    val result = runCatching {
      runBlocking {
        completeAcceptedBootstrap(
          renderOnly = {
            events += "render-only"
            error("render failed")
          },
          syncPeriodicRefresh = {
            events += "periodic-refresh-sync"
            error("periodic failed")
          },
          launchHome = {
            events += "home-launch"
            error("HOME failed")
          },
          finish = {
            finishCount += 1
            events += "finish"
          },
          reportFailure = { step, _ ->
            events += "report-$step"
            error("reporting failed")
          },
        )
      }
    }

    assertTrue(result.isSuccess)
    assertEquals(1, finishCount)
    assertEquals(
      listOf(
        "render-only",
        "report-render-only",
        "periodic-refresh-sync",
        "report-periodic-refresh-sync",
        "home-launch",
        "report-home-launch",
        "finish",
      ),
      events,
    )
  }

  @Test
  fun `throwing finish and reporter cannot block the next completion`() {
    val events = mutableListOf<String>()

    fun deliver(label: String) {
      runBlocking {
        completeAcceptedBootstrap(
          renderOnly = { events += "$label-render" },
          syncPeriodicRefresh = { events += "$label-periodic" },
          launchHome = { events += "$label-home" },
          finish = {
            events += "$label-finish"
            error("$label finish failed")
          },
          reportFailure = { step, _ ->
            events += "$label-report-$step"
            error("$label reporting failed")
          },
        )
      }
    }

    val first = runCatching { deliver("first") }
    val second = runCatching { deliver("second") }

    assertTrue(first.isSuccess)
    assertTrue(second.isSuccess)
    assertEquals(
      listOf(
        "first-render",
        "first-periodic",
        "first-home",
        "first-finish",
        "first-report-finish",
        "second-render",
        "second-periodic",
        "second-home",
        "second-finish",
        "second-report-finish",
      ),
      events,
    )
  }

  @Test
  fun `new Intent replaces Activity intent before callback submission`() {
    val body = functionBody("override fun onNewIntent")
    val setIntentIndex = body.indexOf("setIntent(intent)")
    val dispatchIndex = body.indexOf("handleBootstrapIntent(intent)")

    assertTrue(setIntentIndex >= 0)
    assertTrue(dispatchIndex > setIntentIndex)
  }

  @Test
  fun `destroy detaches UI owner before Activity destruction`() {
    val body = functionBody("override fun onDestroy")
    val detachIndex = body.indexOf("NanoflowWidgetBootstrapProcessCoordinator.detach(")
    val superDestroyIndex = body.indexOf("super.onDestroy()")

    assertTrue(detachIndex >= 0, "destroy must detach the Activity owner")
    assertTrue(superDestroyIndex > detachIndex, "owner must detach before Activity destruction")
  }

  private suspend fun seedActiveOwnerBinding(
    store: NanoflowWidgetStore,
    identity: WidgetDeviceIdentity,
    appWidgetId: Int,
    ownerUserId: String,
    generation: Int,
    entryUrl: String,
  ) {
    val scope = NanoflowWidgetOwnerScope(
      installationId = identity.installationId,
      deviceId = identity.deviceId,
      hostInstanceId = appWidgetId.toString(),
    )
    val contextPending = assertNotNull(
      (store.ownerBinding.prepare(appWidgetId, identity, null) as NanoflowWidgetOwnerPreparation.Ready)
        .state.pending,
    )
    assertTrue(store.ownerBinding.select(
      WidgetOwnerContextPayload(
        installationId = identity.installationId,
        deviceId = identity.deviceId,
        hostInstanceId = appWidgetId.toString(),
        bootstrapNonce = contextPending.nonce,
        ownerUserId = ownerUserId,
        instanceId = null,
      ),
      scope,
    ))
    val registerPending = assertNotNull(
      (store.ownerBinding.prepare(appWidgetId, identity, null) as NanoflowWidgetOwnerPreparation.Ready)
        .state.pending,
    )
    store.finalizeBootstrapPayload(
      WidgetBootstrapPayload(
        widgetToken = "synthetic-widget-token-$generation",
        installationId = identity.installationId,
        deviceId = identity.deviceId,
        supabaseUrl = testWidgetSupabaseUrl(),
        bindingGeneration = generation,
        expiresAt = "2099-01-01T00:00:00Z",
        bootstrapNonce = registerPending.nonce,
        instanceId = registerPending.instanceId,
        hostInstanceId = appWidgetId.toString(),
        bootstrapPhase = NanoflowBootstrapContract.PHASE_REGISTER,
        ownerUserId = ownerUserId,
      ),
      acceptedPushToken = null,
    )
    val start = store.beginAuthoritativeRefresh(appWidgetId)
    assertNotNull(store.commitAuthoritativeRefresh(
      start.ticket,
      NanoflowWidgetAuthoritativeRefreshCommit(
        summary = WidgetSummaryResponse(
          trustState = "trusted",
          sourceState = "cloud-confirmed",
          entryUrl = entryUrl,
        ),
      ),
    ))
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
