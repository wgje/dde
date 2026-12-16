package app.nanoflow.host

import android.appwidget.AppWidgetManager
import android.content.ComponentName
import android.content.Context
import androidx.datastore.preferences.core.edit
import androidx.test.core.app.ApplicationProvider
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withContext
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class NanoflowWidgetRenderPublicationTest {
  private val context: Context = ApplicationProvider.getApplicationContext()

  @Test
  fun `ticket guarded local render overtakes cache without crossing newer authoritative state`() = runBlocking {
    val securePreferences = context.getSharedPreferences(
      "nanoflow-focus-publication-local-priority",
      Context.MODE_PRIVATE,
    )
    val store = NanoflowWidgetStore(context, securePreferences)
    context.widgetDataStore.edit { it.clear() }
    securePreferences.edit().clear().commit()
    try {
      store.seedWidgetBinding(bindingPayload("device-a", 7, 47), acceptedPushToken = null)
      seedAuthoritativeSummary(store, 47, "SUMMARY")
      val cacheAnchor = store.beginRenderPublication(47)
      val localAnchor = store.beginRenderPublication(47)
      val events = mutableListOf<String>()

      assertTrue(store.commitRenderPublication(
        anchor = cacheAnchor,
        authoritativeTicket = null,
        commitIfCurrent = ::commitUnconditionally,
        newSignature = "gate:large",
        expectedLastSignature = null,
        allowPartialUpdate = false,
      ) { events += "cache" })
      var localPartial: Boolean? = null
      assertTrue(store.commitRenderPublication(
        anchor = localAnchor,
        authoritativeTicket = null,
        commitIfCurrent = { block ->
          block()
          true
        },
        newSignature = "focus:large",
        expectedLastSignature = "gate:large",
        allowPartialUpdate = true,
        localTicketGuarded = true,
      ) { partial ->
        localPartial = partial
        events += "focus"
      })
      assertEquals(listOf("cache", "focus"), events)
      assertEquals(false, localPartial)
      assertEquals("focus:large", store.readLastAppliedLayoutSignature(47))

      val rejectedAnchor = store.beginRenderPublication(47)
      val interveningAnchor = store.beginRenderPublication(47)
      assertTrue(store.commitRenderPublication(
        anchor = interveningAnchor,
        authoritativeTicket = null,
        commitIfCurrent = ::commitUnconditionally,
        newSignature = "focus:large",
        expectedLastSignature = "focus:large",
        allowPartialUpdate = true,
      ) {})
      val rejectedEpoch = context.widgetDataStore.data.first()[widgetRenderPublicationEpochKey(47)] ?: 0L
      var rejectedPublished = false
      assertFalse(store.commitRenderPublication(
        anchor = rejectedAnchor,
        authoritativeTicket = null,
        commitIfCurrent = { false },
        newSignature = "gate:large",
        expectedLastSignature = "focus:large",
        allowPartialUpdate = true,
        localTicketGuarded = true,
      ) { rejectedPublished = true })
      assertFalse(rejectedPublished)
      assertEquals(
        rejectedEpoch,
        context.widgetDataStore.data.first()[widgetRenderPublicationEpochKey(47)] ?: 0L,
      )
      assertEquals("focus:large", store.readLastAppliedLayoutSignature(47))

      val staleLocalAnchor = store.beginRenderPublication(47)
      val refresh = store.beginAuthoritativeRefresh(47)
      assertNotNull(store.commitAuthoritativeRefresh(
        refresh.ticket,
        NanoflowWidgetAuthoritativeRefreshCommit(
          summary = WidgetSummaryResponse(code = "REFRESH_Y"),
        ),
      ))
      var staleLocalPublished = false
      assertFalse(store.commitRenderPublication(
        anchor = staleLocalAnchor,
        authoritativeTicket = null,
        commitIfCurrent = { block ->
          block()
          true
        },
        newSignature = "gate:large",
        expectedLastSignature = "focus:large",
        allowPartialUpdate = true,
        localTicketGuarded = true,
      ) { staleLocalPublished = true })
      assertFalse(staleLocalPublished)
      assertEquals("focus:large", store.readLastAppliedLayoutSignature(47))
    } finally {
      context.widgetDataStore.edit { it.clear() }
      securePreferences.edit().clear().commit()
    }
  }

  @Test
  fun `uncertain update clears old signature and forces full layout reconciliation`() = runBlocking {
    val securePreferences = context.getSharedPreferences(
      "nanoflow-focus-publication-uncertain-update",
      Context.MODE_PRIVATE,
    )
    val store = NanoflowWidgetStore(context, securePreferences)
    context.widgetDataStore.edit { it.clear() }
    securePreferences.edit().clear().commit()
    try {
      store.seedWidgetBinding(bindingPayload("device-a", 7, 48), acceptedPushToken = null)
      seedAuthoritativeSummary(store, 48, "SUMMARY")
      val initialAnchor = store.beginRenderPublication(48)
      assertTrue(store.commitRenderPublication(
        anchor = initialAnchor,
        authoritativeTicket = null,
        commitIfCurrent = ::commitUnconditionally,
        newSignature = "focus:large",
        expectedLastSignature = null,
        allowPartialUpdate = false,
      ) {})
      assertEquals("focus:large", store.readLastAppliedLayoutSignature(48))
      val beforeEpoch = context.widgetDataStore.data.first()[widgetRenderPublicationEpochKey(48)] ?: 0L

      val uncertainAnchor = store.beginRenderPublication(48)
      var launcherUpdateCalled = false
      val failure = assertFailsWith<IllegalStateException> {
        store.commitRenderPublication(
          anchor = uncertainAnchor,
          authoritativeTicket = null,
          commitIfCurrent = ::commitUnconditionally,
          newSignature = "focus:large",
          expectedLastSignature = "focus:large",
          allowPartialUpdate = true,
          publish = {
            launcherUpdateCalled = true
            error("launcher update result unknown")
          },
        )
      }
      assertEquals("launcher update result unknown", failure.message)
      assertTrue(launcherUpdateCalled)
      assertNull(store.readLastAppliedLayoutSignature(48))
      assertEquals(
        beforeEpoch + 1L,
        context.widgetDataStore.data.first()[widgetRenderPublicationEpochKey(48)] ?: 0L,
      )

      val reconciliationAnchor = store.beginRenderPublication(48)
      var reconciliationPartial: Boolean? = null
      assertTrue(store.commitRenderPublication(
        anchor = reconciliationAnchor,
        authoritativeTicket = null,
        commitIfCurrent = ::commitUnconditionally,
        newSignature = "focus:large",
        expectedLastSignature = store.readLastAppliedLayoutSignature(48),
        allowPartialUpdate = true,
      ) { partial ->
        reconciliationPartial = partial
      })
      assertEquals(false, reconciliationPartial)
      assertEquals("focus:large", store.readLastAppliedLayoutSignature(48))
    } finally {
      context.widgetDataStore.edit { it.clear() }
      securePreferences.edit().clear().commit()
    }
  }

  @Test
  fun `cancellation after launcher update still finalizes durable publication`() = runBlocking {
    val securePreferences = context.getSharedPreferences(
      "nanoflow-focus-publication-cancellation",
      Context.MODE_PRIVATE,
    )
    val store = NanoflowWidgetStore(context, securePreferences)
    context.widgetDataStore.edit { it.clear() }
    securePreferences.edit().clear().commit()
    try {
      store.seedWidgetBinding(bindingPayload("device-a", 7, 45), acceptedPushToken = null)
      seedAuthoritativeSummary(store, 45, "CACHE")
      val beforeEpoch = context.widgetDataStore.data.first()[widgetRenderPublicationEpochKey(45)] ?: 0L
      val staleCacheAnchor = store.beginRenderPublication(45)
      val anchor = store.beginRenderPublication(45)
      val launcherUpdated = AtomicBoolean(false)
      val publishEntered = CountDownLatch(1)
      val releasePublish = CountDownLatch(1)
      val publication = launch(Dispatchers.Default) {
        store.commitRenderPublication(
          anchor = anchor,
          authoritativeTicket = null,
          commitIfCurrent = ::commitUnconditionally,
          newSignature = "large-focus",
          expectedLastSignature = null,
          allowPartialUpdate = false,
          publish = {
            launcherUpdated.set(true)
            publishEntered.countDown()
            check(releasePublish.await(5, TimeUnit.SECONDS))
          },
        )
      }

      assertTrue(withContext(Dispatchers.IO) { publishEntered.await(5, TimeUnit.SECONDS) })
      publication.cancel(CancellationException("stop after launcher update"))
      releasePublish.countDown()
      publication.join()

      assertTrue(launcherUpdated.get())
      assertEquals("large-focus", store.readLastAppliedLayoutSignature(45))
      assertEquals(
        beforeEpoch + 1L,
        context.widgetDataStore.data.first()[widgetRenderPublicationEpochKey(45)] ?: 0L,
      )
      var staleCachePublished = false
      assertFalse(store.commitRenderPublication(
        anchor = staleCacheAnchor,
        authoritativeTicket = null,
        commitIfCurrent = ::commitUnconditionally,
        newSignature = "gate:large",
        expectedLastSignature = "large-focus",
        allowPartialUpdate = true,
      ) { staleCachePublished = true })
      assertFalse(staleCachePublished)
    } finally {
      context.widgetDataStore.edit { it.clear() }
      securePreferences.edit().clear().commit()
    }
  }

  @Test
  fun `after apply failure still commits signature and epoch`() = runBlocking {
    val securePreferences = context.getSharedPreferences(
      "nanoflow-focus-publication-after-apply",
      Context.MODE_PRIVATE,
    )
    val store = NanoflowWidgetStore(context, securePreferences)
    val appWidgetId = 46
    val appWidgetManager = AppWidgetManager.getInstance(context)
    context.widgetDataStore.edit { it.clear() }
    securePreferences.edit().clear().commit()
    try {
      shadowOf(appWidgetManager).bindAppWidgetId(
        appWidgetId,
        ComponentName(context, NanoflowWidgetReceiver::class.java),
      )
      store.seedWidgetBinding(bindingPayload("device-a", 7, appWidgetId), acceptedPushToken = null)
      store.persistSizeBucket(appWidgetId, "4x2")
      val refresh = store.beginAuthoritativeRefresh(appWidgetId)
      assertNotNull(store.commitAuthoritativeRefresh(
        refresh.ticket,
        NanoflowWidgetAuthoritativeRefreshCommit(
          summary = WidgetSummaryResponse(
            trustState = "verified",
            sourceState = "cloud-confirmed",
            code = "CACHE",
          ),
        ),
      ))
      val beforeEpoch = context.widgetDataStore.data.first()[widgetRenderPublicationEpochKey(appWidgetId)] ?: 0L
      var afterApplyCalled = false

      val failure = assertFailsWith<IllegalStateException> {
        NanoflowWidgetReceiver.renderAndApplyWidget(
          context = context,
          appWidgetManager = appWidgetManager,
          repository = NanoflowWidgetRepository(context, store),
          appWidgetId = appWidgetId,
          partialUpdate = false,
          store = store,
          afterApply = {
            afterApplyCalled = true
            error("after-apply failed")
          },
        )
      }

      assertEquals("after-apply failed", failure.message)
      assertTrue(afterApplyCalled)
      assertNotNull(store.readLastAppliedLayoutSignature(appWidgetId))
      assertEquals(
        beforeEpoch + 1L,
        context.widgetDataStore.data.first()[widgetRenderPublicationEpochKey(appWidgetId)] ?: 0L,
      )
    } finally {
      context.widgetDataStore.edit { it.clear() }
      securePreferences.edit().clear().commit()
    }
  }

  private fun commitUnconditionally(block: () -> Unit): Boolean {
    block()
    return true
  }

  private fun bindingPayload(
    deviceId: String,
    generation: Int,
    appWidgetId: Int,
  ) = WidgetBootstrapPayload(
    widgetToken = "widget-token-$deviceId",
    installationId = "installation-$deviceId",
    deviceId = deviceId,
    supabaseUrl = testWidgetSupabaseUrl(),
    bindingGeneration = generation,
    expiresAt = "2035-01-01T00:00:00Z",
    bootstrapNonce = "nonce-$deviceId",
    instanceId = "instance-$deviceId",
    hostInstanceId = appWidgetId.toString(),
  )

  private suspend fun seedAuthoritativeSummary(
    store: NanoflowWidgetStore,
    appWidgetId: Int,
    code: String,
  ) {
    val start = store.beginAuthoritativeRefresh(appWidgetId)
    assertNotNull(store.commitAuthoritativeRefresh(
      start.ticket,
      NanoflowWidgetAuthoritativeRefreshCommit(summary = WidgetSummaryResponse(code = code)),
    ))
  }
}
