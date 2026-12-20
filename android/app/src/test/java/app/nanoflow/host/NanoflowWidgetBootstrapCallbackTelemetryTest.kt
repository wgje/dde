package app.nanoflow.host

import android.appwidget.AppWidgetManager
import android.content.ComponentName
import android.content.Context
import android.net.Uri
import androidx.datastore.preferences.core.edit
import androidx.test.core.app.ApplicationProvider
import java.util.UUID
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.After
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.shadows.ShadowLog
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertTrue

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class NanoflowWidgetBootstrapCallbackTelemetryTest {
  private val context: Context = ApplicationProvider.getApplicationContext()
  private val appWidgetId = 471

  @Before
  fun setUp(): Unit = runBlocking {
    context.widgetDataStore.edit { it.clear() }
    ShadowLog.clear()
  }

  @After
  fun tearDown(): Unit = runBlocking {
    context.widgetDataStore.edit { it.clear() }
  }

  @Test
  fun `owner-context accepted callback emits safe phase telemetry`(): Unit = runBlocking {
    val fixture = prepareOwnerContext()
    ShadowLog.clear()

    val result = NanoflowWidgetRepository(context, fixture.store).consumeBootstrapUri(
      ownerCallbackUri(
        nonce = fixture.nonce,
        identity = fixture.identity,
        ownerUserId = fixture.ownerUserId,
        instanceId = fixture.serverInstanceId,
      ),
    )

    assertTrue(result.ownerSelected)
    val received = singleTelemetryEvent("widget_bootstrap_callback_received")
    assertEquals("owner-context", received["phase"]?.jsonPrimitive?.content)
    assertEquals(appWidgetId, received["appWidgetId"]?.jsonPrimitive?.intOrNull)
    assertTrue(received["hasServerInstanceId"]?.jsonPrimitive?.booleanOrNull == true)

    val accepted = singleTelemetryEvent("widget_bootstrap_callback_accepted")
    assertEquals("owner-context", accepted["phase"]?.jsonPrimitive?.content)
    assertEquals(appWidgetId, accepted["appWidgetId"]?.jsonPrimitive?.intOrNull)
    assertTrue(accepted["ownerSelected"]?.jsonPrimitive?.booleanOrNull == true)

    val serialized = telemetryEvents().joinToString("\n")
    listOf(
      fixture.identity.installationId,
      fixture.identity.deviceId,
      fixture.nonce,
      fixture.ownerUserId,
      fixture.serverInstanceId,
    ).forEach { forbidden ->
      assertFalse(serialized.contains(forbidden), "callback telemetry leaked $forbidden")
    }
  }

  @Test
  fun `owner-context rejected callback keeps phase and fixed reason without identifiers`(): Unit = runBlocking {
    val fixture = prepareOwnerContext()
    val wrongNonce = UUID.randomUUID().toString()
    ShadowLog.clear()

    val result = NanoflowWidgetRepository(context, fixture.store).consumeBootstrapUri(
      ownerCallbackUri(
        nonce = wrongNonce,
        identity = fixture.identity,
        ownerUserId = fixture.ownerUserId,
        instanceId = fixture.serverInstanceId,
      ),
    )

    assertFalse(result.ownerSelected)
    assertFalse(result.ownerRecoveryRequired)
    val received = singleTelemetryEvent("widget_bootstrap_callback_received")
    assertEquals("owner-context", received["phase"]?.jsonPrimitive?.content)
    val rejected = singleTelemetryEvent("widget_bootstrap_callback_rejected")
    assertEquals("owner-context", rejected["phase"]?.jsonPrimitive?.content)
    assertEquals("owner-selection-rejected", rejected["reason"]?.jsonPrimitive?.content)
    assertEquals(appWidgetId, rejected["appWidgetId"]?.jsonPrimitive?.intOrNull)

    val serialized = telemetryEvents().joinToString("\n")
    listOf(
      fixture.identity.installationId,
      fixture.identity.deviceId,
      fixture.nonce,
      wrongNonce,
      fixture.ownerUserId,
      fixture.serverInstanceId,
    ).forEach { forbidden ->
      assertFalse(serialized.contains(forbidden), "callback telemetry leaked $forbidden")
    }
  }

  @Test
  fun `declared owner-context payload with a token is still received and rejected by phase`(): Unit = runBlocking {
    val fixture = prepareOwnerContext()
    ShadowLog.clear()
    val malformed = Uri.Builder()
      .scheme("nanoflow-widget")
      .authority("bootstrap")
      .appendQueryParameter("widgetBootstrapPhase", "owner-context")
      .appendQueryParameter("widgetToken", "must-not-be-logged")
      .build()

    val result = NanoflowWidgetRepository(context, fixture.store).consumeBootstrapUri(malformed)

    assertFalse(result.accepted)
    assertFalse(result.ownerSelected)
    val received = singleTelemetryEvent("widget_bootstrap_callback_received")
    assertEquals("owner-context", received["phase"]?.jsonPrimitive?.content)
    val rejected = singleTelemetryEvent("widget_bootstrap_callback_rejected")
    assertEquals("owner-context", rejected["phase"]?.jsonPrimitive?.content)
    assertEquals("invalid-payload", rejected["reason"]?.jsonPrimitive?.content)
    assertFalse(telemetryEvents().joinToString("\n").contains("must-not-be-logged"))
  }

  private data class OwnerContextFixture(
    val store: NanoflowWidgetStore,
    val identity: WidgetDeviceIdentity,
    val nonce: String,
    val ownerUserId: String,
    val serverInstanceId: String,
  )

  private suspend fun prepareOwnerContext(): OwnerContextFixture {
    val appWidgetManager = AppWidgetManager.getInstance(context)
    shadowOf(appWidgetManager).bindAppWidgetId(
      appWidgetId,
      ComponentName(context, NanoflowWidgetReceiver::class.java),
    )
    val store = contextStore()
    val identity = store.ensureDeviceIdentity()
    store.ensureInstanceId(appWidgetId)
    store.persistSizeBucket(appWidgetId, "2x2")
    val prepared = store.ownerBinding.prepare(appWidgetId, identity, null) as NanoflowWidgetOwnerPreparation.Ready
    val nonce = assertNotNull(prepared.state.pending).nonce
    return OwnerContextFixture(
      store = store,
      identity = identity,
      nonce = nonce,
      ownerUserId = UUID.randomUUID().toString(),
      serverInstanceId = UUID.randomUUID().toString(),
    )
  }

  private fun contextStore(): NanoflowWidgetStore = NanoflowWidgetStore(
    context,
    context.getSharedPreferences("callback-telemetry-${System.nanoTime()}", Context.MODE_PRIVATE),
  )

  private fun ownerCallbackUri(
    nonce: String,
    identity: WidgetDeviceIdentity,
    ownerUserId: String,
    instanceId: String,
  ): Uri = Uri.Builder()
    .scheme("nanoflow-widget")
    .authority("bootstrap")
    .appendQueryParameter("widgetBootstrapPhase", "owner-context")
    .appendQueryParameter("widgetInstallationId", identity.installationId)
    .appendQueryParameter("widgetDeviceId", identity.deviceId)
    .appendQueryParameter("widgetBootstrapNonce", nonce)
    .appendQueryParameter("widgetOwnerUserId", ownerUserId)
    .appendQueryParameter("widgetHostInstanceId", appWidgetId.toString())
    .appendQueryParameter("widgetInstanceId", instanceId)
    .build()

  private fun telemetryEvents(): List<JsonObject> =
    ShadowLog.getLogsForTag("NanoFlowWidget").mapNotNull { log ->
      runCatching { Json.parseToJsonElement(log.msg).jsonObject }.getOrNull()
    }

  private fun singleTelemetryEvent(name: String): JsonObject {
    val matches = telemetryEvents().filter { it["event"]?.jsonPrimitive?.content == name }
    assertEquals(1, matches.size, "expected exactly one $name event")
    return matches.single()
  }
}
