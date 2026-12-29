package app.nanoflow.host

import android.appwidget.AppWidgetManager
import android.content.ComponentName
import android.content.Context
import android.os.Bundle
import android.view.View
import android.view.ViewGroup
import android.widget.TextView
import androidx.datastore.preferences.core.edit
import androidx.test.core.app.ApplicationProvider
import androidx.work.Data
import androidx.work.ListenableWorker
import java.util.UUID
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.async
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import org.junit.After
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertIs
import kotlin.test.assertNotEquals
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class NanoflowWidgetRecoveryRenderTest {
  private val context: Context = ApplicationProvider.getApplicationContext()
  private val securePreferences = context.getSharedPreferences(
    "nanoflow-widget-recovery-render-test",
    Context.MODE_PRIVATE,
  )
  private val store = NanoflowWidgetStore(context, securePreferences)

  @Before
  fun setUp(): Unit = runBlocking { resetWidgetState() }

  @After
  fun tearDown(): Unit = runBlocking { resetWidgetState() }

  @Test
  fun `recovery refresh renders and updates app widget instead of succeeding on an empty flow`(): Unit =
    runBlocking {
      val appWidgetId = 421
      val appWidgetManager = AppWidgetManager.getInstance(context)
      val shadow = shadowOf(appWidgetManager)
      shadow.setAlwaysRecreateViewsDuringUpdate(true)
      shadow.bindAppWidgetId(
        appWidgetId,
        ComponentName(context, NanoflowWidgetReceiver::class.java),
      )
      context.widgetDataStore.edit { prefs ->
        prefs[ownerIdentityKey(appWidgetId)] = "{corrupt-recovery-owner"
        prefs[instanceIdKey(appWidgetId)] = UUID.randomUUID().toString()
        prefs[sizeBucketKey(appWidgetId)] = "4x2"
      }
      val repository = NanoflowWidgetRepository(context, store)
      var appliedToLauncher = false
      var reportedFailure: Throwable? = null
      val outcome = NanoflowWidgetRefreshOrchestrator(
        refresh = {
          NanoflowWidgetTargetedRefresh.refreshFlow(
            inputData = Data.Builder()
              .putString("reason", "recovery-regression")
              .putInt(NanoflowWidgetTargetedRefresh.TARGET_APP_WIDGET_ID_KEY, appWidgetId)
              .build(),
            context = context,
            appWidgetManager = appWidgetManager,
            repository = repository,
            reason = "recovery-regression",
            sweep = NanoflowWidgetBootstrapSweepState(),
          )
        },
        render = { ticket ->
          NanoflowWidgetReceiver.renderAndApplyWidget(
            context = context,
            appWidgetManager = appWidgetManager,
            repository = repository,
            appWidgetId = ticket.appWidgetId,
            partialUpdate = true,
            store = store,
            authoritativeTicket = ticket,
            afterApply = { appliedToLauncher = true },
          )
        },
        ensureToken = {},
        reportFailure = { _, error -> reportedFailure = error },
      ).run()

      assertNull(reportedFailure)
      assertTrue(appliedToLauncher)
      assertEquals(NanoflowWidgetRefreshOutcome.SUCCESS, outcome)
      assertIs<ListenableWorker.Result.Success>(NanoflowWidgetBootstrapSweepState().complete(outcome))
      val renderedView = assertNotNull(shadow.getViewFor(appWidgetId))
      assertTrue(
        collectText(renderedView).contains(context.getString(R.string.nanoflow_widget_recovery_title)),
        "the refresh path must apply the recovery surface to the launcher widget",
      )
      assertNotNull(store.readLastAppliedLayoutSignature(appWidgetId))
      assertNull(store.readSummary(appWidgetId), "recovery rendering must not synthesize an authoritative summary")
    }

  @Test
  fun `fresh summary cannot let a burst refresh skip the active recovery surface`(): Unit = runBlocking {
    val appWidgetId = 422
    store.seedWidgetBinding(
      WidgetBootstrapPayload(
        widgetToken = "synthetic-recovery-token",
        installationId = UUID.randomUUID().toString(),
        deviceId = UUID.randomUUID().toString(),
        supabaseUrl = testWidgetSupabaseUrl(),
        bindingGeneration = 7,
        expiresAt = "2099-01-01T00:00:00Z",
        bootstrapNonce = "",
        instanceId = UUID.randomUUID().toString(),
        hostInstanceId = appWidgetId.toString(),
      ),
      acceptedPushToken = null,
    )
    val start = store.beginAuthoritativeRefresh(appWidgetId)
    assertNotNull(
      store.commitAuthoritativeRefresh(
        start.ticket,
        NanoflowWidgetAuthoritativeRefreshCommit(
          summary = WidgetSummaryResponse(
            trustState = "verified",
            sourceState = "cloud-confirmed",
          ),
        ),
      ),
    )
    context.widgetDataStore.edit { prefs ->
      prefs[ownerIdentityKey(appWidgetId)] = "{corrupt-after-cloud-summary"
    }
    assertTrue(store.ownerRecoveryRequired(appWidgetId))

    val reason = "${NanoflowWidgetTwaSessionRefresh.TWA_SESSION_BURST_REASON_PREFIX}0s"
    val dirtyEpoch = NanoflowWidgetTwaSessionRefresh.markDirty(context)
    val summaryUpdatedAtMs = assertNotNull(store.readSummaryUpdatedAt(appWidgetId))
    assertTrue(
      NanoflowWidgetTwaSessionRefresh.shouldSkip(
        reason = reason,
        sessionStartedAtMs = 1L,
        scheduledDirtyEpoch = dirtyEpoch,
        currentDirtyEpoch = NanoflowWidgetTwaSessionRefresh.currentDirtyEpoch(context),
        summaryUpdatedAtMs = summaryUpdatedAtMs,
        sourceState = "cloud-confirmed",
      ),
      "precondition: the cached summary would normally make a burst refresh a no-op",
    )

    val ticket = assertNotNull(
      NanoflowWidgetTwaSessionRefresh.refreshIfCurrentSession(
        inputData = Data.Builder()
          .putLong(NanoflowWidgetTwaSessionRefresh.TWA_SESSION_STARTED_AT_KEY, 1L)
          .putLong(NanoflowWidgetTwaSessionRefresh.TWA_SESSION_DIRTY_EPOCH_KEY, dirtyEpoch)
          .build(),
        context = context,
        repository = NanoflowWidgetRepository(context, store),
        reason = reason,
        appWidgetId = appWidgetId,
        store = store,
      ),
    )
    assertEquals(NanoflowWidgetTargetSettlementQuality.DEGRADED, ticket.completionQuality)
    assertNotNull(
      store.readSummary(appWidgetId),
      "recovery refresh must preserve the prior owner-scoped summary without remote or synthetic writes",
    )
  }

  @Test
  fun `launcher size options replace the compact layout and keep the bound summary`() = runBlocking {
    val appWidgetId = 423
    val manager = AppWidgetManager.getInstance(context)
    val host = shadowOf(manager)
    host.setAlwaysRecreateViewsDuringUpdate(true)
    host.bindAppWidgetId(appWidgetId, ComponentName(context, NanoflowWidgetReceiver::class.java))
    val boundStore = store
    val instanceId = UUID.randomUUID().toString()
    boundStore.seedWidgetBinding(
      WidgetBootstrapPayload(
        widgetToken = "synthetic-resize-token",
        installationId = UUID.randomUUID().toString(),
        deviceId = UUID.randomUUID().toString(),
        supabaseUrl = testWidgetSupabaseUrl(),
        bindingGeneration = 7,
        expiresAt = "2099-01-01T00:00:00Z",
        bootstrapNonce = "",
        instanceId = instanceId,
        hostInstanceId = appWidgetId.toString(),
      ),
      acceptedPushToken = null,
    )
    try {
      NanoflowWidgetLifecycleCallbackProcessCoordinator.storeProviderForTest = { boundStore }
      val summary = WidgetSummaryResponse(
        trustState = "verified",
        sourceState = "cloud-confirmed",
        focus = WidgetFocusSummary(active = true, valid = true, title = "Resize fixture"),
      )
      val started = boundStore.beginAuthoritativeRefresh(appWidgetId)
      assertNotNull(boundStore.commitAuthoritativeRefresh(started.ticket, NanoflowWidgetAuthoritativeRefreshCommit(summary)))
      suspend fun resize(width: Int, height: Int) {
        val options = Bundle().apply {
          putInt(AppWidgetManager.OPTION_APPWIDGET_MIN_WIDTH, width)
          putInt(AppWidgetManager.OPTION_APPWIDGET_MIN_HEIGHT, height)
        }
        val finished = CompletableDeferred<Unit>()
        NanoflowWidgetLifecycleCallbackProcessCoordinator.submitOptionsChanged(context, manager, appWidgetId, options) {
          finished.complete(Unit)
        }
        withTimeout(5_000) { finished.await() }
      }
      resize(190, 108)
      assertEquals("2x2", boundStore.readSizeBucket(appWidgetId))
      assertTrue(assertNotNull(boundStore.readLastAppliedLayoutSignature(appWidgetId)).startsWith("compact"))
      assertNull(assertNotNull(host.getViewFor(appWidgetId)).findViewById<View>(R.id.nano_widget_tab_list))
      resize(290, 220)
      assertEquals("4x3", boundStore.readSizeBucket(appWidgetId))
      val resizedSignature = assertNotNull(boundStore.readLastAppliedLayoutSignature(appWidgetId))
      val model = NanoflowWidgetRepository(context, boundStore).buildRenderModel(appWidgetId)
      assertEquals(WidgetSizeTier.LARGE, model.sizeTier)
      assertTrue(resizedSignature.startsWith("large-focus"), "Applied $resizedSignature")
      assertNotNull(assertNotNull(host.getViewFor(appWidgetId)).findViewById<View>(R.id.nano_widget_tab_list))
      assertEquals(instanceId, boundStore.readInstanceId(appWidgetId))
      assertEquals(summary, boundStore.readSummary(appWidgetId))
    } finally {
      NanoflowWidgetLifecycleCallbackProcessCoordinator.storeProviderForTest = null
      boundStore.clearBindingState(clearPendingPushToken = true)
    }
  }

  @Test
  fun `a superseded refresh cannot take the ticket from the newly selected Focus session`() = runBlocking {
    val id = 424
    val old = UUID.randomUUID().toString()
    val selected = UUID.randomUUID().toString()
    store.seedWidgetBinding(
      WidgetBootstrapPayload(
        widgetToken = "synthetic-scope-token", installationId = UUID.randomUUID().toString(),
        deviceId = UUID.randomUUID().toString(), supabaseUrl = testWidgetSupabaseUrl(),
        bindingGeneration = 7, expiresAt = "2099-01-01T00:00:00Z", bootstrapNonce = "",
        instanceId = UUID.randomUUID().toString(), hostInstanceId = id.toString(),
      ),
      acceptedPushToken = null,
    )
    fun summary(session: String) = WidgetSummaryResponse(
      trustState = "verified", sourceState = "cloud-confirmed", summaryVersion = "summary-$session",
      focus = WidgetFocusSummary(active = true, valid = true, focusSessionId = session),
    )
    val first = store.beginAuthoritativeRefresh(id)
    assertNotNull(store.commitAuthoritativeRefresh(first.ticket, NanoflowWidgetAuthoritativeRefreshCommit(summary(old))))
    assertEquals(WidgetFocusPickerSelectionResult.SELECTED, store.saveFocusPickerSelection(assertNotNull(store.readFocusPickerScope(id)), old))
    assertTrue(store.isFocusActionScopeCurrent(id, old))
    val oldStarted = CompletableDeferred<Unit>()
    val newStarted = CompletableDeferred<Unit>()
    val releaseOld = CompletableDeferred<Unit>()
    val releaseNew = CompletableDeferred<Unit>()
    val repository = NanoflowWidgetRepository(context, store) { _, _, body ->
      val session = Json.parseToJsonElement(body).jsonObject["focusSessionId"]?.jsonPrimitive?.content
      when (session) {
        old -> { oldStarted.complete(Unit); releaseOld.await() }
        selected -> { newStarted.complete(Unit); releaseNew.await() }
        else -> error("Unexpected Focus request scope")
      }
      NanoflowWidgetRepository.HttpResponse(200, Json.encodeToString(WidgetSummaryResponse.serializer(), summary(requireNotNull(session))))
    }
    val oldRefresh = async { repository.refreshWidget(id) }
    try {
      withTimeout(5_000) { oldStarted.await() }
      val scope = assertNotNull(store.readFocusPickerScope(id))
      assertEquals(WidgetFocusPickerSelectionResult.SELECTED, store.saveFocusPickerSelection(scope, selected))
      assertFalse(store.isFocusActionScopeCurrent(id, old))
      assertFalse(store.isFocusActionScopeCurrent(id, selected))
      val newRefresh = async { repository.refreshWidget(id) }
      withTimeout(5_000) { newStarted.await() }
      releaseOld.complete(Unit)
      assertNull(oldRefresh.await(), "The superseded request must not issue a replacement ticket")
      releaseNew.complete(Unit)
      assertTrue(assertNotNull(newRefresh.await()).isCurrent())
      assertEquals(selected, store.readSummary(id)?.focus?.focusSessionId)
      assertFalse(store.isFocusActionScopeCurrent(id, old))
      assertTrue(store.isFocusActionScopeCurrent(id, selected))
    } finally {
      releaseOld.complete(Unit)
      releaseNew.complete(Unit)
    }
  }

  @Test
  fun `the first unbound refresh can still publish the setup screen`() = runBlocking {
    val id = 425
    val repository = NanoflowWidgetRepository(context, store) { _, _, _ ->
      error("An unbound widget must not request a cloud summary")
    }
    val ticket = assertNotNull(repository.refreshWidget(id))
    assertTrue(ticket.isCurrent())
    assertTrue(repository.buildRenderModel(id).showSetup)
  }

  @Test
  fun `new widget on bound installation waits for its exact registration before fetching`() = runBlocking {
    val existingId = 426
    val newId = 427
    val binding = WidgetBootstrapPayload(
      widgetToken = "synthetic-widget-token", installationId = UUID.randomUUID().toString(),
      deviceId = UUID.randomUUID().toString(), supabaseUrl = testWidgetSupabaseUrl(),
      bindingGeneration = 7, expiresAt = "2099-01-01T00:00:00Z", bootstrapNonce = "",
      instanceId = UUID.randomUUID().toString(), hostInstanceId = existingId.toString(),
    )
    store.seedWidgetBinding(binding, acceptedPushToken = null)
    val requests = mutableListOf<String?>()
    val repository = NanoflowWidgetRepository(context, store) { _, _, body ->
      requests += Json.parseToJsonElement(body).jsonObject["instanceId"]?.jsonPrimitive?.content
      NanoflowWidgetRepository.HttpResponse(200, """{"trustState":"verified","sourceState":"cloud-confirmed","summaryVersion":"synthetic-version"}""")
    }

    assertNotNull(repository.refreshWidget(newId))
    val instanceId = assertNotNull(store.readInstanceId(newId))
    assertTrue(repository.buildRenderModel(newId).showSetup)
    assertEquals("INSTANCE_NOT_ACTIVE", repository.refreshSummary(newId).code)
    assertTrue(requests.isEmpty())

    store.seedWidgetBinding(binding, acceptedPushToken = null)
    assertEquals("INSTANCE_NOT_ACTIVE", repository.refreshSummary(newId).code)
    assertTrue(requests.isEmpty())
    repository.refreshSummary(existingId)
    assertEquals(listOf(binding.instanceId), requests)

    val identity = WidgetDeviceIdentity(binding.installationId, binding.deviceId, "synthetic-secret")
    val preparation = store.ownerBinding.prepare(newId, identity, null) as NanoflowWidgetOwnerPreparation.Ready
    val contextNonce = assertNotNull(preparation.state.pending).nonce
    val owner = UUID.randomUUID().toString()
    val registeredInstanceId = UUID.randomUUID().toString()
    val scope = NanoflowWidgetOwnerScope(binding.installationId, binding.deviceId, newId.toString())
    val beforeSelection = assertNotNull(repository.refreshWidget(newId))
    assertTrue(store.ownerBinding.select(
      WidgetOwnerContextPayload(binding.installationId, binding.deviceId, newId.toString(), contextNonce, owner, registeredInstanceId),
      scope,
    ))
    assertFalse(beforeSelection.isCurrent())
    assertEquals(registeredInstanceId, store.readInstanceId(newId))
    assertNotEquals(instanceId, registeredInstanceId)
    val register = store.ownerBinding.prepare(newId, identity, null) as NanoflowWidgetOwnerPreparation.Ready
    val newBinding = binding.copy(
      instanceId = registeredInstanceId, hostInstanceId = newId.toString(),
      ownerUserId = owner, bootstrapPhase = NanoflowBootstrapContract.PHASE_REGISTER,
      bootstrapNonce = assertNotNull(register.state.pending).nonce,
    )
    val staleCallback = runCatching {
      store.finalizeBootstrapPayload(newBinding.copy(bootstrapNonce = contextNonce), acceptedPushToken = null)
    }
    assertIs<IllegalStateException>(staleCallback.exceptionOrNull())
    assertEquals("INSTANCE_NOT_ACTIVE", repository.refreshSummary(newId).code)
    assertEquals(listOf(binding.instanceId), requests)

    store.finalizeBootstrapPayload(newBinding, acceptedPushToken = null)
    repository.refreshSummary(newId)
    assertEquals(listOf(binding.instanceId, registeredInstanceId), requests)
  }

  private suspend fun resetWidgetState() {
    store.clearAllWidgetState(clearPendingPushToken = true) { false }
    securePreferences.edit().clear().commit()
    context.widgetDataStore.edit { it.clear() }
  }

  private fun collectText(view: View): List<String> = buildList {
    if (view is TextView) add(view.text?.toString().orEmpty())
    if (view is ViewGroup) {
      for (index in 0 until view.childCount) addAll(collectText(view.getChildAt(index)))
    }
  }
}
