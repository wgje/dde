package app.nanoflow.host

import android.appwidget.AppWidgetManager
import android.content.ComponentName
import android.content.Context
import android.view.View
import android.view.ViewGroup
import android.widget.TextView
import androidx.datastore.preferences.core.edit
import androidx.test.core.app.ApplicationProvider
import androidx.work.Data
import androidx.work.ListenableWorker
import java.util.UUID
import kotlinx.coroutines.runBlocking
import org.junit.After
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import kotlin.test.assertEquals
import kotlin.test.assertIs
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
