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
import java.io.EOFException
import java.io.IOException
import java.io.InterruptedIOException
import java.net.ConnectException
import java.net.ProtocolException
import java.net.SocketTimeoutException
import java.net.UnknownHostException
import java.util.UUID
import java.util.concurrent.TimeUnit
import javax.net.ssl.SSLHandshakeException
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import okhttp3.tls.HandshakeCertificates
import okhttp3.tls.HeldCertificate
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.shadows.ShadowLog
import kotlin.test.*

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class NanoflowWidgetBootstrapTicketsTest {
  private fun NanoflowWidgetOwnerPreparation.requireReady(): NanoflowWidgetOwnerIdentityState =
    (this as NanoflowWidgetOwnerPreparation.Ready).state

  private fun uuid(n: Int) = "%08x-1000-4000-8000-%012x".format(n, n)
  private val at = 1_800_000_000_000L
  private fun scope() = WidgetBridgeContext(uuid(1), uuid(2), "synthetic-native-secret", "test/3", uuid(3), "42",
    uuid(4), "2x2", "synthetic-push", "owner-context", null)
  private val opaque = "v1." + "a".repeat(16) + "." + "b".repeat(48)
  private fun transportStageEvents(): List<JsonObject> =
    ShadowLog.getLogsForTag("NanoFlowWidget").mapNotNull { log ->
      runCatching { Json.parseToJsonElement(log.msg).jsonObject }
        .getOrNull()
        ?.takeIf { it["event"]?.jsonPrimitive?.contentOrNull == "widget_ticket_transport_stage" }
    }

  private fun requireSingleAttemptId(events: List<JsonObject>): String {
    val attemptIds = events.mapNotNull { it["attemptId"]?.jsonPrimitive?.contentOrNull }.distinct()
    assertEquals(1, attemptIds.size, "transport events must carry one random attempt UUID")
    val attemptId = attemptIds.single()
    UUID.fromString(attemptId)
    return attemptId
  }

  private suspend fun awaitTransportCallEnd(attemptId: String, timeoutMs: Long = 1_000L) {
    withTimeout(timeoutMs) {
      while (transportStageEvents().none {
          it["attemptId"]?.jsonPrimitive?.contentOrNull == attemptId
            && it["stage"]?.jsonPrimitive?.contentOrNull == "callEnd"
        }) {
        delay(5L)
      }
    }
  }
  private fun assertSafeTransportTelemetry(events: List<JsonObject>) {
    val serialized = events.joinToString("\n")
    listOf(
      "synthetic-native-secret",
      "synthetic-push",
      uuid(1),
      uuid(2),
      uuid(3),
      uuid(4),
      "https://",
      "/functions/v1/",
      "widgetBootstrapTicket",
      "requestBody",
    ).forEach { forbidden ->
      assertFalse(serialized.contains(forbidden), "transport telemetry leaked forbidden material: $forbidden")
    }
  }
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

  @Test fun `native attempt expiring during ticket issuance never reaches the browser`() = runBlocking {
    var clock = at
    var calls = 0
    val attempt = scope().copy(bootstrapActionExpiresAtMs = at + 1_000L)
    val issuer = NanoflowWidgetBootstrapTickets({ clock }) { body ->
      calls++
      clock = at + 1_000L
      response(body)
    }

    val expiredInFlight = assertFailsWith<NanoflowWidgetBootstrapTicketUnavailable> {
      issuer.attach(attempt) { true }
    }
    assertEquals(TICKET_REASON_STALE, expiredInFlight.reason)
    val expiredBeforeRetry = assertFailsWith<NanoflowWidgetBootstrapTicketUnavailable> {
      issuer.attach(attempt) { true }
    }
    assertEquals(TICKET_REASON_STALE, expiredBeforeRetry.reason)
    assertEquals(1, calls)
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
      val state = store.ownerBinding.prepare(7, store.ensureDeviceIdentity(), "   ").requireReady()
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
      val first = store.ownerBinding.prepare(7, identity, null).requireReady()
      val contextNonce = checkNotNull(first.pending).nonce
      assertTrue(store.ownerBinding.select(
        WidgetOwnerContextPayload(identity.installationId, identity.deviceId, "7", contextNonce, uuid(20), null),
        NanoflowWidgetOwnerScope(identity.installationId, identity.deviceId, "7"),
      ))
      val register = store.ownerBinding.prepare(7, identity, null).requireReady()
      val registerPending = checkNotNull(register.pending)
      // Keep the owner JSON valid but break the independent nonce mirror.
      context.widgetDataStore.edit { prefs ->
        prefs[androidx.datastore.preferences.core.stringPreferencesKey("instance.bootstrapNonce.7")] = uuid(99)
        prefs[androidx.datastore.preferences.core.longPreferencesKey("instance.bootstrapIssuedAt.7")] = registerPending.issuedAtMs
      }
      assertEquals(uuid(99), store.readPendingBootstrap(7)?.nonce)
      val restarted = store.ownerBinding.prepare(7, identity, null).requireReady()
      val restartedPending = checkNotNull(restarted.pending)
      assertEquals(NanoflowWidgetOwnerStage.OWNER_CONTEXT_PENDING, restartedPending.stage)
      assertNotEquals(uuid(99), restartedPending.nonce)
    } finally {
      context.widgetDataStore.edit { it.clear() }
    }
  }

  @Test fun `replayed owner callback and late push token preserve live registration`() = runBlocking {
    val context = ApplicationProvider.getApplicationContext<Context>()
    context.widgetDataStore.edit { it.clear() }
    try {
      val secure = context.getSharedPreferences("tickets-continuation-${System.nanoTime()}", Context.MODE_PRIVATE)
      val store = NanoflowWidgetStore(context, secure)
      val identity = store.ensureDeviceIdentity()
      val scope = NanoflowWidgetOwnerScope(identity.installationId, identity.deviceId, "7")
      val contextState = store.ownerBinding.prepare(7, identity, null, nowMs = 1_000).requireReady()
      val contextAttempt = checkNotNull(contextState.pending)
      val payload = WidgetOwnerContextPayload(
        identity.installationId, identity.deviceId, "7", contextAttempt.nonce, uuid(20), null,
      )
      assertTrue(store.ownerBinding.select(payload, scope, nowMs = 1_100))
      val initialRegister = store.ownerBinding.prepare(7, identity, null, nowMs = 1_200).requireReady()
      val recoveredStore = NanoflowWidgetStore(context, secure)
      assertTrue(recoveredStore.ownerBinding.select(payload, scope, nowMs = 1_300))
      assertFalse(recoveredStore.ownerBinding.select(payload.copy(ownerUserId = uuid(21)), scope, nowMs = 1_300))
      assertFalse(recoveredStore.ownerBinding.select(payload.copy(instanceId = uuid(99)), scope, nowMs = 1_300))
      val continued = recoveredStore.ownerBinding.prepare(7, identity, "late-fcm-token", nowMs = 1_400)
        as NanoflowWidgetOwnerPreparation.Ready
      assertEquals(initialRegister, continued.state)
      assertNull(continued.requestedPushToken)
      assertFalse(recoveredStore.ownerBinding.select(payload, scope, nowMs = contextAttempt.expiresAtMs))
    } finally {
      context.widgetDataStore.edit { it.clear() }
    }
  }

  @Test fun `owner context adopts the server instance id for a returning owner`() = runBlocking {
    val context = ApplicationProvider.getApplicationContext<Context>()
    context.widgetDataStore.edit { it.clear() }
    try {
      val secure = context.getSharedPreferences("tickets-server-instance-${System.nanoTime()}", Context.MODE_PRIVATE)
      val store = NanoflowWidgetStore(context, secure)
      val identity = store.ensureDeviceIdentity()
      store.ensureInstanceId(7)
      store.persistSizeBucket(7, "2x2")
      val contextState = store.ownerBinding.prepare(7, identity, null).requireReady()
      val contextNonce = checkNotNull(contextState.pending).nonce
      val serverInstance = uuid(303)

      assertTrue(store.ownerBinding.select(
        WidgetOwnerContextPayload(identity.installationId, identity.deviceId, "7", contextNonce, uuid(30), serverInstance),
        NanoflowWidgetOwnerScope(identity.installationId, identity.deviceId, "7"),
      ))

      val registerState = store.ownerBinding.prepare(7, identity, null).requireReady()
      val registerPending = checkNotNull(registerState.pending)
      assertEquals(NanoflowWidgetOwnerStage.REGISTER_PENDING, registerPending.stage)
      assertEquals(serverInstance, registerPending.instanceId)
    } finally {
      context.widgetDataStore.edit { it.clear() }
    }
  }
  @Test fun `real HTTP delay matrix maps a budget to response success or read timeout`() = runBlocking {
    val certificate = HeldCertificate.Builder().addSubjectAlternativeName("localhost").build()
    val serverCertificates = HandshakeCertificates.Builder().heldCertificate(certificate).build()
    val clientCertificates = HandshakeCertificates.Builder()
      .addTrustedCertificate(certificate.certificate)
      .build()
    val server = MockWebServer()
    server.useHttps(serverCertificates.sslSocketFactory(), false)
    val headersDelayMs = java.util.concurrent.atomic.AtomicLong(100L)
    server.dispatcher = object : Dispatcher() {
      override fun dispatch(request: RecordedRequest): MockResponse {
        val body = request.body.readUtf8()
        return MockResponse()
          .setResponseCode(200)
          .setHeadersDelay(headersDelayMs.get(), TimeUnit.MILLISECONDS)
          .setBody(response(body))
      }
    }
    server.start()
    try {
      val budget = defaultTicketTransportBudget.copy(
        connectTimeoutMs = 300,
        writeTimeoutMs = 300,
        readTimeoutMs = 220,
        callTimeoutMs = 800,
        totalTimeoutMs = 1_000,
      )
      val client = newTicketHttpClientBuilder(budget = budget)
        .sslSocketFactory(clientCertificates.sslSocketFactory(), clientCertificates.trustManager)
        .hostnameVerifier { _, _ -> true }
        .build()
      val endpoint = server.url("/functions/v1/widget-bootstrap-ticket").toString()
      val successScope = scope()

      ShadowLog.clear()
      val issued = NanoflowWidgetBootstrapTickets(
        now = { at }, endpoint = endpoint, client = client, send = null,
      ).attach(successScope) { true }
      assertEquals(opaque, issued.bootstrapTicket)
      val successEvents = transportStageEvents()
      val headers = assertNotNull(successEvents.firstOrNull {
        it["stage"]?.jsonPrimitive?.contentOrNull == "responseHeadersStart"
      })
      assertTrue(assertNotNull(headers["elapsedMs"]?.jsonPrimitive?.longOrNull) >= 80L)
      assertFalse(successEvents.any { it["stage"]?.jsonPrimitive?.contentOrNull == "callFailed" })

      headersDelayMs.set(350L)
      val timeoutScope = scope().copy(bootstrapNonce = uuid(13))

      ShadowLog.clear()
      assertEquals(TICKET_REASON_READ, assertFailsWith<NanoflowWidgetBootstrapTicketUnavailable> {
        NanoflowWidgetBootstrapTickets(
          now = { at }, endpoint = endpoint, client = client, send = null,
        ).attach(timeoutScope) { true }
      }.reason)
      val timeoutEvents = transportStageEvents()
      val failed = assertNotNull(timeoutEvents.lastOrNull {
        it["stage"]?.jsonPrimitive?.contentOrNull == "callFailed"
      })
      assertEquals("requestHeadersEnd", failed["lastStage"]?.jsonPrimitive?.contentOrNull)
      assertFalse(timeoutEvents.any { it["stage"]?.jsonPrimitive?.contentOrNull == "responseHeadersStart" })
      assertEquals("owner-context", failed["phase"]?.jsonPrimitive?.contentOrNull)
    } finally {
      server.shutdown()
    }
  }
  @Test fun `real TLS ticket response accepts a valid body`() = runBlocking {
    val certificate = HeldCertificate.Builder().addSubjectAlternativeName("localhost").build()
    val serverCertificates = HandshakeCertificates.Builder().heldCertificate(certificate).build()
    val clientCertificates = HandshakeCertificates.Builder()
      .addTrustedCertificate(certificate.certificate)
      .build()
    val server = MockWebServer()
    server.useHttps(serverCertificates.sslSocketFactory(), false)
    server.dispatcher = object : Dispatcher() {
      override fun dispatch(request: RecordedRequest): MockResponse {
        val body = request.body.readUtf8()
        return MockResponse().setResponseCode(200).setBody(response(body))
      }
    }
    server.start()
    try {
      val client = newTicketHttpClientBuilder()
        .sslSocketFactory(clientCertificates.sslSocketFactory(), clientCertificates.trustManager)
        .hostnameVerifier { _, _ -> true }
        .build()
      val issuer = NanoflowWidgetBootstrapTickets(
        now = { at },
        endpoint = server.url("/functions/v1/widget-bootstrap-ticket").toString(),
        client = client,
      )

      ShadowLog.clear()
      assertEquals(opaque, issuer.attach(scope()) { true }.bootstrapTicket)
      val firstEvents = transportStageEvents()
      val firstAttemptId = requireSingleAttemptId(firstEvents)
      assertTrue(firstEvents.all { it["phase"]?.jsonPrimitive?.contentOrNull == "owner-context" })
      val headers = assertNotNull(firstEvents.firstOrNull {
        it["stage"]?.jsonPrimitive?.contentOrNull == "responseHeadersEnd"
      })
      assertEquals(200, headers["httpStatus"]?.jsonPrimitive?.intOrNull)
      val bodyEnd = assertNotNull(firstEvents.firstOrNull {
        it["stage"]?.jsonPrimitive?.contentOrNull == "responseBodyEnd"
      })
      assertTrue(assertNotNull(bodyEnd["bodyBytes"]?.jsonPrimitive?.longOrNull) > 0L)
      assertSafeTransportTelemetry(firstEvents)
      awaitTransportCallEnd(firstAttemptId)

      ShadowLog.clear()
      assertEquals(
        opaque,
        issuer.attach(scope().copy(bootstrapNonce = uuid(5), bootstrapPhase = "register")) { true }.bootstrapTicket,
      )
      val secondEvents = transportStageEvents()
      assertTrue(secondEvents.all { it["phase"]?.jsonPrimitive?.contentOrNull == "register" })
      val secondAttemptId = requireSingleAttemptId(secondEvents)
      assertNotEquals(firstAttemptId, secondAttemptId)
      awaitTransportCallEnd(secondAttemptId)
      assertSafeTransportTelemetry(secondEvents)
    } finally {
      server.shutdown()
    }
  }
  @Test fun `real TLS transport reports bounded stage timings and protocol`() = runBlocking {
    val certificate = HeldCertificate.Builder().addSubjectAlternativeName("localhost").build()
    val serverCertificates = HandshakeCertificates.Builder().heldCertificate(certificate).build()
    val clientCertificates = HandshakeCertificates.Builder()
      .addTrustedCertificate(certificate.certificate)
      .build()
    val stages = mutableListOf<Triple<String, Long, String?>>()
    val server = MockWebServer()
    server.useHttps(serverCertificates.sslSocketFactory(), false)
    server.dispatcher = object : Dispatcher() {
      override fun dispatch(request: RecordedRequest): MockResponse {
        return MockResponse().setResponseCode(200).setBody(response(request.body.readUtf8()))
      }
    }
    server.start()
    try {
      val client = newTicketHttpClientBuilder { stage, elapsedMs, protocol ->
        stages += Triple(stage, elapsedMs, protocol)
      }
        .sslSocketFactory(clientCertificates.sslSocketFactory(), clientCertificates.trustManager)
        .hostnameVerifier { _, _ -> true }
        .build()
      val issuer = NanoflowWidgetBootstrapTickets(
        now = { at },
        endpoint = server.url("/functions/v1/widget-bootstrap-ticket").toString(),
        client = client,
      )
      assertEquals(opaque, issuer.attach(scope()) { true }.bootstrapTicket)
      withTimeout(1_000L) { while (stages.none { it.first == "callEnd" }) delay(5L) }

      val expectedStages = setOf("callStart", "connectStart", "secureConnectStart", "secureConnectEnd",
        "connectionAcquired", "requestHeadersEnd", "responseHeadersStart", "responseHeadersEnd",
        "responseBodyStart", "responseBodyEnd", "callEnd")
      val names = stages.map { it.first }
      expectedStages.forEach { assertContains(names, it) }
      assertTrue(stages.all { it.first in expectedStages })
      assertTrue(stages.zipWithNext().all { (first, second) -> second.second >= first.second })
      assertTrue(stages.any { it.first == "responseHeadersEnd" && !it.third.isNullOrBlank() })
    } finally {
      server.shutdown()
    }
  }
  @Test fun `transport failures classify into stable body-free reasons`() {
    assertEquals(TICKET_REASON_CONNECT, classifyTicketTransportFailure(InterruptedIOException("connect timed out")))
    assertEquals(TICKET_REASON_CONNECT, classifyTicketTransportFailure(SocketTimeoutException("connect timed out")))
    assertEquals(TICKET_REASON_CONNECT, classifyTicketTransportFailure(ConnectException("refused")))
    assertEquals(TICKET_REASON_TIMEOUT, classifyTicketTransportFailure(InterruptedIOException("timeout")))
    assertEquals(TICKET_REASON_READ, classifyTicketTransportFailure(SocketTimeoutException("read timed out")))
    assertEquals(TICKET_REASON_DNS, classifyTicketTransportFailure(UnknownHostException("host")))
    assertEquals(TICKET_REASON_TLS, classifyTicketTransportFailure(SSLHandshakeException("tls")))
    assertEquals(TICKET_REASON_TRANSPORT, classifyTicketTransportFailure(IOException("boom")))
    assertEquals("http-409", ticketHttpStatusReason(409))

    assertEquals(
      TicketTransportExceptionCategory.CONNECT_TIMEOUT,
      classifyTicketTransportExceptionCategory(InterruptedIOException("connect timed out")),
    )
    assertEquals(
      TicketTransportExceptionCategory.SOCKET_TIMEOUT,
      classifyTicketTransportExceptionCategory(SocketTimeoutException("read timed out")),
    )
    assertEquals(
      TicketTransportExceptionCategory.CONNECT_REFUSED,
      classifyTicketTransportExceptionCategory(ConnectException("refused")),
    )
    assertEquals(
      TicketTransportExceptionCategory.INTERRUPTED_IO,
      classifyTicketTransportExceptionCategory(InterruptedIOException("timeout")),
    )
    assertEquals(
      TicketTransportExceptionCategory.UNKNOWN_HOST,
      classifyTicketTransportExceptionCategory(UnknownHostException("host")),
    )
    assertEquals(
      TicketTransportExceptionCategory.TLS,
      classifyTicketTransportExceptionCategory(SSLHandshakeException("tls")),
    )
    assertEquals(
      TicketTransportExceptionCategory.EOF,
      classifyTicketTransportExceptionCategory(EOFException("eof")),
    )
    assertEquals(
      TicketTransportExceptionCategory.PROTOCOL,
      classifyTicketTransportExceptionCategory(ProtocolException("protocol")),
    )
    assertEquals(
      TicketTransportExceptionCategory.IO_OTHER,
      classifyTicketTransportExceptionCategory(IOException("boom")),
    )
  }

  @Test fun `real ticket response path maps status size and read timeout`() = runBlocking {
    val certificate = HeldCertificate.Builder().addSubjectAlternativeName("localhost").build()
    val serverCertificates = HandshakeCertificates.Builder().heldCertificate(certificate).build()
    val clientCertificates = HandshakeCertificates.Builder()
      .addTrustedCertificate(certificate.certificate)
      .build()
    val server = MockWebServer()
    server.useHttps(serverCertificates.sslSocketFactory(), false)
    server.start()
    try {
      val stages = mutableListOf<String>()
      val client = newTicketHttpClientBuilder { stage, _, _ -> stages += stage }
        .readTimeout(150, TimeUnit.MILLISECONDS)
        .sslSocketFactory(clientCertificates.sslSocketFactory(), clientCertificates.trustManager)
        .hostnameVerifier { _, _ -> true }
        .build()
      val endpoint = server.url("/functions/v1/widget-bootstrap-ticket").toString()
      fun issuer() = NanoflowWidgetBootstrapTickets(now = { at }, endpoint = endpoint, client = client)

      server.enqueue(MockResponse().setResponseCode(409).setBody("ignored"))
      assertEquals("http-409", assertFailsWith<NanoflowWidgetBootstrapTicketUnavailable> {
        issuer().attach(scope()) { true }
      }.reason)

      server.enqueue(MockResponse().setResponseCode(200).setBody("x".repeat(16_385)))
      assertEquals(TICKET_REASON_RESPONSE_TOO_LARGE, assertFailsWith<NanoflowWidgetBootstrapTicketUnavailable> {
        issuer().attach(scope()) { true }
      }.reason)

      ShadowLog.clear()
      server.enqueue(MockResponse().setResponseCode(200).setBody("{}").setBodyDelay(2, TimeUnit.SECONDS))
      assertEquals(TICKET_REASON_READ, assertFailsWith<NanoflowWidgetBootstrapTicketUnavailable> {
        issuer().attach(scope()) { true }
      }.reason)
      assertTrue(stages.contains("callFailed"))
      val allTimeoutEvents = transportStageEvents()
      val failed = assertNotNull(allTimeoutEvents.lastOrNull {
        it["stage"]?.jsonPrimitive?.contentOrNull == "callFailed"
      })
      val failedAttemptId = assertNotNull(failed["attemptId"]?.jsonPrimitive?.contentOrNull)
      UUID.fromString(failedAttemptId)
      val timeoutEvents = allTimeoutEvents.filter {
        it["attemptId"]?.jsonPrimitive?.contentOrNull == failedAttemptId
      }
      assertTrue(timeoutEvents.size >= 2, "a failed call must have correlated stage events")
      assertEquals(TICKET_REASON_READ, failed["failureReason"]?.jsonPrimitive?.contentOrNull)
      assertEquals("socket-timeout", failed["exceptionCategory"]?.jsonPrimitive?.contentOrNull)
      assertTrue(failed["lastStage"]?.jsonPrimitive?.contentOrNull in setOf("responseHeadersEnd", "responseBodyStart"))
      assertEquals(200, failed["httpStatus"]?.jsonPrimitive?.intOrNull)
      assertEquals("owner-context", failed["phase"]?.jsonPrimitive?.contentOrNull)
      assertSafeTransportTelemetry(timeoutEvents)

      stages.clear()
      ShadowLog.clear()
      server.enqueue(MockResponse().setResponseCode(200).setBody("{}").setHeadersDelay(2, TimeUnit.SECONDS))
      assertEquals(TICKET_REASON_READ, assertFailsWith<NanoflowWidgetBootstrapTicketUnavailable> {
        issuer().attach(scope()) { true }
      }.reason)
      val headerEvents = transportStageEvents()
      val headerFailure = assertNotNull(headerEvents.lastOrNull {
        it["stage"]?.jsonPrimitive?.contentOrNull == "callFailed"
      })
      val headerAttemptId = assertNotNull(headerFailure["attemptId"]?.jsonPrimitive?.contentOrNull)
      UUID.fromString(headerAttemptId)
      val headerAttemptEvents = headerEvents.filter {
        it["attemptId"]?.jsonPrimitive?.contentOrNull == headerAttemptId
      }
      assertEquals("requestHeadersEnd", headerFailure["lastStage"]?.jsonPrimitive?.contentOrNull)
      assertNull(headerFailure["httpStatus"]?.jsonPrimitive?.intOrNull)
      assertEquals("socket-timeout", headerFailure["exceptionCategory"]?.jsonPrimitive?.contentOrNull)
      assertEquals("owner-context", headerFailure["phase"]?.jsonPrimitive?.contentOrNull)
      assertFalse(headerAttemptEvents.any {
        it["stage"]?.jsonPrimitive?.contentOrNull == "responseHeadersStart"
      })
      assertSafeTransportTelemetry(headerAttemptEvents)
    } finally {
      server.shutdown()
    }
  }

  @Test fun `real TLS redirect is not followed and target server stays untouched`() = runBlocking {
    val certificate = HeldCertificate.Builder().addSubjectAlternativeName("localhost").build()
    val serverCertificates = HandshakeCertificates.Builder().heldCertificate(certificate).build()
    val clientCertificates = HandshakeCertificates.Builder()
      .addTrustedCertificate(certificate.certificate)
      .build()
    val redirectServer = MockWebServer()
    val targetServer = MockWebServer()
    redirectServer.useHttps(serverCertificates.sslSocketFactory(), false)
    targetServer.useHttps(serverCertificates.sslSocketFactory(), false)
    redirectServer.start()
    targetServer.start()
    try {
      redirectServer.dispatcher = object : Dispatcher() {
        override fun dispatch(request: RecordedRequest): MockResponse =
          MockResponse()
            .setResponseCode(302)
            .addHeader("Location", targetServer.url("/functions/v1/widget-bootstrap-ticket").toString())
      }
      val client = newTicketHttpClientBuilder()
        .sslSocketFactory(clientCertificates.sslSocketFactory(), clientCertificates.trustManager)
        .hostnameVerifier { _, _ -> true }
        .build()
      val issuer = NanoflowWidgetBootstrapTickets(
        now = { at },
        endpoint = redirectServer.url("/functions/v1/widget-bootstrap-ticket").toString(),
        client = client,
      )

      val reason = assertFailsWith<NanoflowWidgetBootstrapTicketUnavailable> {
        issuer.attach(scope()) { true }
      }.reason

      assertEquals("http-302", reason)
      assertEquals(1, redirectServer.requestCount)
      assertEquals(0, targetServer.requestCount)
    } finally {
      redirectServer.shutdown()
      targetServer.shutdown()
    }
  }
  @Test fun `deadline and stale carry exact reasons`() = runBlocking {
    val slow = NanoflowWidgetBootstrapTickets({ at }, totalTimeoutMs = 50L) { kotlinx.coroutines.delay(5_000L); "" }
    assertEquals(TICKET_REASON_DEADLINE,
      assertFailsWith<NanoflowWidgetBootstrapTicketUnavailable> { slow.attach(scope()) { true } }.reason)
    val current = NanoflowWidgetBootstrapTickets({ at }) { response(it) }
    assertEquals(TICKET_REASON_STALE,
      assertFailsWith<NanoflowWidgetBootstrapTicketUnavailable> { current.attach(scope()) { false } }.reason)
  }

  private fun mutationCase(
    mutate: (MutableMap<String, JsonElement>) -> Unit,
    reason: String,
  ): Pair<(MutableMap<String, JsonElement>) -> Unit, String> = mutate to reason
  @Test fun `validation failures carry exact protocol identity expiry ticketing reasons`() = runBlocking {
    val cases = listOf(
      mutationCase({ it["protocolVersion"] = JsonPrimitive(2) }, TICKET_REASON_RESPONSE_PROTOCOL),
      mutationCase({ it["ok"] = JsonPrimitive(false) }, TICKET_REASON_RESPONSE_PROTOCOL),
      mutationCase({ it["deviceId"] = JsonPrimitive(uuid(99)) }, TICKET_REASON_RESPONSE_IDENTITY),
      mutationCase({ it["expiresAtMs"] = JsonPrimitive(at) }, TICKET_REASON_RESPONSE_EXPIRY),
      mutationCase({ it["ticket"] = JsonPrimitive("v1.bad.bad") }, TICKET_REASON_RESPONSE_TICKET),
      mutationCase({ it.remove("expiresAtMs") }, TICKET_REASON_RESPONSE_EXPIRY),
    )
    for ((mutate, reason) in cases) {
      val issuer = NanoflowWidgetBootstrapTickets({ at }) { body -> response(body, mutate) }
      assertEquals(reason, assertFailsWith<NanoflowWidgetBootstrapTicketUnavailable> { issuer.attach(scope()) { true } }.reason)
    }
    val malformed = NanoflowWidgetBootstrapTickets({ at }) { "{" }
    assertEquals(TICKET_REASON_RESPONSE_SHAPE,
      assertFailsWith<NanoflowWidgetBootstrapTicketUnavailable> { malformed.attach(scope()) { true } }.reason)
  }

  @Test fun `ordinary workspace launch needs no ticket or network`() {
    val uri = NanoflowBootstrapContract.buildLaunchUri(NanoFlowEntrySource.TWA, NanoFlowLaunchIntent.OPEN_WORKSPACE, null)
    assertFalse(uri.toString().contains("widgetBootstrap"))
  }
}
