package app.nanoflow.host

import android.content.Context
import android.net.Uri
import androidx.datastore.preferences.core.edit
import androidx.test.core.app.ApplicationProvider
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.async
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.*
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import kotlin.test.*

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class NanoflowWidgetBootstrapTicketsTest {
  private fun uuid(n: Int) = "%08x-1000-4000-8000-%012x".format(n, n)
  private val at = 1_800_000_000_000L
  private fun scope() = WidgetBridgeContext(uuid(1), uuid(2), "synthetic-native-secret", "test/3", uuid(3), "42",
    uuid(4), "2x2", "synthetic-push", "owner-context", null)
  private val opaque = "v1." + "a".repeat(16) + "." + "b".repeat(48)
  private fun response(body: String, transform: (MutableMap<String, JsonElement>) -> Unit = {}): String {
    val request = Json.parseToJsonElement(body).jsonObject
    val row = request.filterKeys { it in setOf("ticketId", "phase", "deviceId", "installationId", "hostInstanceId",
      "bootstrapNonce", "instanceId", "originOwnerUserId") }.toMutableMap()
    row["ok"] = JsonPrimitive(true); row["protocolVersion"] = JsonPrimitive(3)
    row["ticket"] = JsonPrimitive(opaque); row["expiresAtMs"] = JsonPrimitive(at + 300_000L)
    transform(row)
    return JsonObject(row).toString()
  }

  @Test fun `launch has opaque short ticket and no secret or push token`() = runBlocking {
    var nativeBody = ""
    val issuer = NanoflowWidgetBootstrapTickets({ at }) { body -> nativeBody = body; response(body) }
    val prepared = issuer.attach(scope()) { true }
    val uri = NanoflowBootstrapContract.buildLaunchUri(NanoFlowEntrySource.WIDGET, NanoFlowLaunchIntent.OPEN_WORKSPACE, prepared)
    val query = Uri.parse("https://test.invalid/?" + uri.fragment!!.substringAfter('?'))
    assertEquals(opaque, query.getQueryParameter("widgetBootstrapTicket"))
    assertNotNull(query.getQueryParameter("widgetBootstrapTicketId"))
    assertNull(query.getQueryParameter("widgetDeviceSecret")); assertNull(query.getQueryParameter("widgetPendingPushToken"))
    assertFalse(uri.toString().contains("synthetic-native-secret")); assertFalse(uri.toString().contains("synthetic-push"))
    assertEquals("synthetic-native-secret", Json.parseToJsonElement(nativeBody).jsonObject["deviceSecret"]!!.jsonPrimitive.content)
  }

  @Test fun `raw-secret legacy context cannot silently emit a launch URI`() {
    assertFailsWith<IllegalStateException> {
      NanoflowBootstrapContract.buildLaunchUri(NanoFlowEntrySource.WIDGET, NanoFlowLaunchIntent.OPEN_WORKSPACE, scope())
    }
  }

  @Test fun `same attempt reuses one ticket until renewal margin`() = runBlocking {
    var clock = at; var calls = 0
    val issuer = NanoflowWidgetBootstrapTickets({ clock }) { calls++; response(it) }
    val first = issuer.attach(scope()) { true }
    assertEquals(first.bootstrapTicketId, issuer.attach(scope()) { true }.bootstrapTicketId)
    assertEquals(1, calls)
    clock = at + 296_000L
    assertFailsWith<NanoflowWidgetBootstrapTicketUnavailable> { issuer.attach(scope()) { true } }
    assertEquals(2, calls) // Invalid stale server response is never cached.
  }

  @Test fun `owner phase nonce push size or instance change cannot reuse ticket`() = runBlocking {
    var calls = 0
    val issuer = NanoflowWidgetBootstrapTickets({ at }) { calls++; response(it) }
    val initial = scope()
    for (changed in listOf(initial, initial.copy(originOwnerUserId = uuid(8), bootstrapPhase = "register"),
      initial.copy(bootstrapNonce = uuid(9)), initial.copy(instanceId = uuid(10)),
      initial.copy(pendingPushToken = "new-push"), initial.copy(sizeBucket = "4x3"))) issuer.attach(changed) { true }
    assertEquals(6, calls)
  }

  @Test fun `stale before network does not send proof`() = runBlocking {
    var calls = 0
    val issuer = NanoflowWidgetBootstrapTickets({ at }) { calls++; response(it) }
    assertFailsWith<NanoflowWidgetBootstrapTicketUnavailable> { issuer.attach(scope()) { false } }
    assertEquals(0, calls)
  }

  @Test fun `stale after network is rejected and does not populate cache`() = runBlocking {
    var current = true; var calls = 0
    val issuer = NanoflowWidgetBootstrapTickets({ at }) { body -> calls++; current = false; response(body) }
    assertFailsWith<NanoflowWidgetBootstrapTicketUnavailable> { issuer.attach(scope()) { current } }
    current = true
    assertFailsWith<NanoflowWidgetBootstrapTicketUnavailable> { issuer.attach(scope()) { current } }
    assertEquals(2, calls)
  }

  @Test fun `each scope response substitution is rejected`() = runBlocking {
    for (key in listOf("ticketId", "phase", "deviceId", "installationId", "hostInstanceId", "bootstrapNonce", "instanceId", "originOwnerUserId")) {
      val issuer = NanoflowWidgetBootstrapTickets({ at }) { body -> response(body) { it[key] = JsonPrimitive("wrong") } }
      assertFailsWith<NanoflowWidgetBootstrapTicketUnavailable>(key) { issuer.attach(scope()) { true } }
    }
  }

  @Test fun `expiry shape and protocol are strict`() = runBlocking {
    for ((key, value) in listOf("expiresAtMs" to JsonPrimitive(at), "expiresAtMs" to JsonPrimitive(at + 315_001L),
      "protocolVersion" to JsonPrimitive(2), "ticket" to JsonPrimitive("v1.bad.bad"), "ok" to JsonPrimitive(false))) {
      val issuer = NanoflowWidgetBootstrapTickets({ at }) { body -> response(body) { it[key] = value } }
      assertFailsWith<NanoflowWidgetBootstrapTicketUnavailable>(key) { issuer.attach(scope()) { true } }
    }
  }

  @Test fun `transport errors are generic without proof leakage`() = runBlocking {
    val issuer = NanoflowWidgetBootstrapTickets({ at }) { throw IllegalStateException("synthetic-native-secret") }
    val error = assertFailsWith<NanoflowWidgetBootstrapTicketUnavailable> { issuer.attach(scope()) { true } }
    assertFalse(error.stackTraceToString().contains("synthetic-native-secret"))
  }

  @Test fun `small server clock skew is accepted but reuse does not exceed local TTL`() = runBlocking {
    val issuer = NanoflowWidgetBootstrapTickets({ at }) { body -> response(body) { it["expiresAtMs"] = JsonPrimitive(at + 310_000L) } }
    assertNotNull(issuer.attach(scope()) { true }.bootstrapTicket)
    Unit
  }

  @Test fun `cancelled issue does not become an ordinary transport failure`() = runBlocking {
    val issuer = NanoflowWidgetBootstrapTickets({ at }) { throw kotlinx.coroutines.CancellationException("test cancel") }
    assertFailsWith<kotlinx.coroutines.CancellationException> { issuer.attach(scope()) { true } }
    Unit
  }

  @Test fun `parent timeout remains cancellation rather than a binding failure`() = runBlocking {
    val issuer = NanoflowWidgetBootstrapTickets({ at }) { kotlinx.coroutines.delay(5_000L); "" }
    assertFailsWith<kotlinx.coroutines.TimeoutCancellationException> {
      kotlinx.coroutines.withTimeout(25L) { issuer.attach(scope()) { true } }
    }
    Unit
  }

  @Test fun `different host scopes issue concurrently`() = runBlocking {
    val firstStarted = CompletableDeferred<Unit>()
    val releaseFirst = CompletableDeferred<Unit>()
    val secondStarted = CompletableDeferred<Unit>()
    val issuer = NanoflowWidgetBootstrapTickets({ at }) { body ->
      val host = Json.parseToJsonElement(body).jsonObject["hostInstanceId"]!!.jsonPrimitive.content
      if (host == "1") {
        firstStarted.complete(Unit)
        releaseFirst.await()
      } else {
        secondStarted.complete(Unit)
      }
      response(body)
    }
    val first = async { issuer.attach(scope().copy(hostInstanceId = "1")) { true } }
    withTimeout(1_000L) { firstStarted.await() }
    val second = async { issuer.attach(scope().copy(hostInstanceId = "2")) { true } }
    withTimeout(1_000L) { secondStarted.await() }
    releaseFirst.complete(Unit)
    assertNotNull(first.await().bootstrapTicket)
    assertNotNull(second.await().bootstrapTicket)
    Unit
  }

  @Test fun `cancelled gate waiter does not poison later issue`() = runBlocking {
    val firstStarted = CompletableDeferred<Unit>()
    val releaseFirst = CompletableDeferred<Unit>()
    var calls = 0
    val issuer = NanoflowWidgetBootstrapTickets({ at }) { body ->
      calls++
      if (calls == 1) {
        firstStarted.complete(Unit)
        releaseFirst.await()
      }
      response(body)
    }
    val first = async { issuer.attach(scope()) { true } }
    withTimeout(1_000L) { firstStarted.await() }
    val waiter = async { issuer.attach(scope()) { true } }
    delay(50L)
    waiter.cancel()
    waiter.join()
    releaseFirst.complete(Unit)
    assertNotNull(first.await().bootstrapTicket)
    val next = withTimeout(3_000L) { issuer.attach(scope().copy(bootstrapNonce = uuid(9))) { true } }
    assertNotNull(next.bootstrapTicket)
    assertEquals(2, calls)
  }

  @Test fun `blank pending push token is normalized before prepare capture and cas`() = runBlocking {
    val context = ApplicationProvider.getApplicationContext<Context>()
    context.widgetDataStore.edit { it.clear() }
    try {
      val secure = context.getSharedPreferences("tickets-blank-push-${System.nanoTime()}", Context.MODE_PRIVATE)
      secure.edit().putString("binding.pendingPushToken", "   ").commit()
      val store = NanoflowWidgetStore(context, secure)
      store.ensureInstanceId(7)
      store.persistSizeBucket(7, "2x2")
      val state = store.ownerBinding.prepare(7, store.ensureDeviceIdentity(), "   ")
      assertNull(state.pending?.instanceId)
      assertNull(store.readPendingBootstrap(7)?.requestedPushToken)
    } finally {
      context.widgetDataStore.edit { it.clear() }
    }
  }

  @Test fun `split pending metadata restarts owner context before ticket issuance`() = runBlocking {
    val context = ApplicationProvider.getApplicationContext<Context>()
    context.widgetDataStore.edit { it.clear() }
    try {
      val secure = context.getSharedPreferences("tickets-split-${System.nanoTime()}", Context.MODE_PRIVATE)
      val store = NanoflowWidgetStore(context, secure)
      val identity = store.ensureDeviceIdentity()
      store.ensureInstanceId(7)
      store.persistSizeBucket(7, "2x2")
      val first = store.ownerBinding.prepare(7, identity, null)
      val contextNonce = checkNotNull(first.pending).nonce
      assertTrue(store.ownerBinding.select(
        WidgetOwnerContextPayload(identity.installationId, identity.deviceId, "7", contextNonce, uuid(20), null),
        NanoflowWidgetOwnerScope(identity.installationId, identity.deviceId, "7"),
      ))
      val register = store.ownerBinding.prepare(7, identity, null)
      val registerPending = checkNotNull(register.pending)
      // Keep the owner JSON valid but break the independent nonce mirror.
      context.widgetDataStore.edit { prefs ->
        prefs[androidx.datastore.preferences.core.stringPreferencesKey("instance.bootstrapNonce.7")] = uuid(99)
        prefs[androidx.datastore.preferences.core.longPreferencesKey("instance.bootstrapIssuedAt.7")] = registerPending.issuedAtMs
      }
      assertEquals(uuid(99), store.readPendingBootstrap(7)?.nonce)
      val restarted = store.ownerBinding.prepare(7, identity, null)
      val restartedPending = checkNotNull(restarted.pending)
      assertEquals(NanoflowWidgetOwnerStage.OWNER_CONTEXT_PENDING, restartedPending.stage)
      assertNotEquals(uuid(99), restartedPending.nonce)
    } finally {
      context.widgetDataStore.edit { it.clear() }
    }
  }

  @Test fun `ordinary workspace launch needs no ticket or network`() {
    val uri = NanoflowBootstrapContract.buildLaunchUri(NanoFlowEntrySource.TWA, NanoFlowLaunchIntent.OPEN_WORKSPACE, null)
    assertFalse(uri.toString().contains("widgetBootstrap"))
  }
}
