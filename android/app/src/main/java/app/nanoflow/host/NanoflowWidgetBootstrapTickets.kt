package app.nanoflow.host

import kotlinx.coroutines.CancellableContinuation
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.json.*
import okhttp3.Call
import okhttp3.Callback
import okhttp3.Connection
import okhttp3.EventListener
import okhttp3.Handshake
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Protocol
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import okhttp3.ResponseBody
import okio.Buffer
import java.io.EOFException
import java.io.IOException
import java.io.InterruptedIOException
import java.net.ConnectException
import java.net.ProtocolException
import java.net.InetSocketAddress
import java.net.Proxy
import java.net.SocketTimeoutException
import java.net.UnknownHostException
import java.util.UUID
import java.util.concurrent.TimeUnit
import javax.net.ssl.SSLException
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException

private const val TICKET_PATH = "/functions/v1/widget-bootstrap-ticket"
private const val TOTAL_TIMEOUT_MS = 12_000L
// Keep the transport deadline below the outer coroutine budget so its reason wins before `deadline`.
private const val TRANSPORT_TIMEOUT_MS = 11_000L
private const val CONNECT_TIMEOUT_MS = 2_000L
private const val READ_TIMEOUT_MS = 8_000L
private const val WRITE_TIMEOUT_MS = 1_000L

internal data class TicketTransportBudget(
  val connectTimeoutMs: Long,
  val writeTimeoutMs: Long,
  val readTimeoutMs: Long,
  val callTimeoutMs: Long,
  val totalTimeoutMs: Long,
) {
  init {
    require(connectTimeoutMs > 0L) { "connectTimeoutMs must be positive" }
    require(writeTimeoutMs > 0L) { "writeTimeoutMs must be positive" }
    require(readTimeoutMs > 0L) { "readTimeoutMs must be positive" }
    require(callTimeoutMs > 0L) { "callTimeoutMs must be positive" }
    require(totalTimeoutMs > callTimeoutMs) { "totalTimeoutMs must exceed callTimeoutMs" }
  }
}

internal val defaultTicketTransportBudget = TicketTransportBudget(
  connectTimeoutMs = CONNECT_TIMEOUT_MS,
  writeTimeoutMs = WRITE_TIMEOUT_MS,
  readTimeoutMs = READ_TIMEOUT_MS,
  callTimeoutMs = TRANSPORT_TIMEOUT_MS,
  totalTimeoutMs = TOTAL_TIMEOUT_MS,
)
private const val MAX_REQUEST_BYTES = 16_384
private const val MAX_RESPONSE_BYTES = 16_384
private const val MAX_CACHE_ENTRIES = 64
private const val RENEWAL_MARGIN_MS = 5_000L
private const val PROTOCOL_VERSION = 3
private const val TICKET_TTL_MS = 300_000L
private const val MAX_SERVER_CLOCK_SKEW_MS = 15_000L
private const val JSON_CONTENT_TYPE = "application/json; charset=utf-8"

/**
 * Stable, body-free failure reasons. They are safe to log: no response body, secret or user data.
 */
internal const val TICKET_REASON_UNAVAILABLE = "unavailable"
internal const val TICKET_REASON_DEADLINE = "deadline"
internal const val TICKET_REASON_STALE = "stale"
internal const val TICKET_REASON_ENDPOINT = "endpoint"
internal const val TICKET_REASON_REQUEST_TOO_LARGE = "request-too-large"
internal const val TICKET_REASON_RESPONSE_TOO_LARGE = "response-too-large"
internal const val TICKET_REASON_RESPONSE_SHAPE = "response-shape"
internal const val TICKET_REASON_RESPONSE_PROTOCOL = "response-protocol"
internal const val TICKET_REASON_RESPONSE_IDENTITY = "response-identity"
internal const val TICKET_REASON_RESPONSE_EXPIRY = "response-expiry"
internal const val TICKET_REASON_RESPONSE_TICKET = "response-ticket"
internal const val TICKET_REASON_DNS = "dns"
internal const val TICKET_REASON_TLS = "tls"
internal const val TICKET_REASON_CONNECT = "connect"
internal const val TICKET_REASON_READ = "read"
internal const val TICKET_REASON_TIMEOUT = "timeout"
internal const val TICKET_REASON_TRANSPORT = "transport"

private data class ScopeKey(val installationId: String, val deviceId: String, val hostInstanceId: String)

/** No raw transport/error body is exposed to telemetry or UI; only a stable reason is carried. */
internal class NanoflowWidgetBootstrapTicketUnavailable(
  internal val reason: String = TICKET_REASON_UNAVAILABLE,
) : IllegalStateException("Widget bootstrap ticket unavailable: $reason")

/** Maps a non-2xx status to a body-free reason; the response body is never read or logged. */
internal fun ticketHttpStatusReason(status: Int): String = "http-$status"

/** Classifies transport failures without exposing messages that may contain host or proxy details. */
internal fun classifyTicketTransportFailure(error: IOException): String = when {
  error is UnknownHostException -> TICKET_REASON_DNS
  error is SSLException -> TICKET_REASON_TLS
  error is SocketTimeoutException ->
    if (error.message?.contains("connect", ignoreCase = true) == true) TICKET_REASON_CONNECT
    else TICKET_REASON_READ
  error is ConnectException -> TICKET_REASON_CONNECT
  error is InterruptedIOException ->
    if (error.message?.contains("connect", ignoreCase = true) == true) TICKET_REASON_CONNECT
    else TICKET_REASON_TIMEOUT
  else -> TICKET_REASON_TRANSPORT
}
internal enum class TicketTransportExceptionCategory(val wireValue: String) {
  UNKNOWN_HOST("unknown-host"),
  TLS("tls"),
  CONNECT_TIMEOUT("connect-timeout"),
  CONNECT_REFUSED("connect-refused"),
  SOCKET_TIMEOUT("socket-timeout"),
  INTERRUPTED_IO("interrupted-io"),
  EOF("eof"),
  PROTOCOL("protocol"),
  IO_OTHER("io-other"),
}

internal fun classifyTicketTransportExceptionCategory(
  error: IOException,
): TicketTransportExceptionCategory = when {
  error is UnknownHostException -> TicketTransportExceptionCategory.UNKNOWN_HOST
  error is SSLException -> TicketTransportExceptionCategory.TLS
  error is SocketTimeoutException ->
    if (error.message?.contains("connect", ignoreCase = true) == true) {
      TicketTransportExceptionCategory.CONNECT_TIMEOUT
    } else {
      TicketTransportExceptionCategory.SOCKET_TIMEOUT
    }
  error is ConnectException -> TicketTransportExceptionCategory.CONNECT_REFUSED
  error is InterruptedIOException ->
    if (error.message?.contains("connect", ignoreCase = true) == true) {
      TicketTransportExceptionCategory.CONNECT_TIMEOUT
    } else {
      TicketTransportExceptionCategory.INTERRUPTED_IO
    }
  error is EOFException -> TicketTransportExceptionCategory.EOF
  error is ProtocolException -> TicketTransportExceptionCategory.PROTOCOL
  else -> TicketTransportExceptionCategory.IO_OTHER
}

private data class TicketAttemptContext(
  val phase: String,
  val attemptId: String,
)

internal data class TicketTransportStageEvent(
  val stage: String,
  val elapsedMs: Long,
  val protocol: String?,
  val phase: String,
  val attemptId: String,
  val lastStage: String? = null,
  val httpStatus: Int? = null,
  val bodyBytes: Long? = null,
  val exceptionCategory: TicketTransportExceptionCategory? = null,
  val failureReason: String? = null,
)

/** Emits only fixed, body-free transport stage names and bounded correlation metadata. */
internal fun emitTicketTransportStage(stage: String, elapsedMs: Long, protocol: String?) {
  emitTicketTransportStage(
    TicketTransportStageEvent(
      stage = stage,
      elapsedMs = elapsedMs,
      protocol = protocol,
      phase = "unknown",
      attemptId = "unknown",
    ),
  )
}

internal fun emitTicketTransportStage(event: TicketTransportStageEvent) {
  val fields = buildMap<String, Any> {
    put("stage", event.stage)
    put("elapsedMs", event.elapsedMs.coerceAtLeast(0L))
    put("phase", event.phase)
    put("attemptId", event.attemptId)
    event.protocol?.takeIf { it.isNotBlank() }?.let { put("protocol", it.lowercase()) }
    event.lastStage?.let { put("lastStage", it) }
    event.httpStatus?.takeIf { it in 100..599 }?.let { put("httpStatus", it) }
    event.bodyBytes?.takeIf { it >= 0L }?.let { put("bodyBytes", it) }
    event.exceptionCategory?.let { put("exceptionCategory", it.wireValue) }
    event.failureReason?.takeIf { it.isNotBlank() }?.let { put("failureReason", it) }
  }
  NanoflowWidgetTelemetry.info(event = "widget_ticket_transport_stage", fields = fields)
}

/** One listener per call; never reads or records URL, address, headers, body or credentials. */
private class TicketTransportStageListener(
  private val reportEvent: (TicketTransportStageEvent) -> Unit,
  private val reportStage: (String, Long, String?) -> Unit,
) : EventListener() {
  private var startedAtNanos: Long? = null
  private var attempt: TicketAttemptContext? = null
  private var lastStage: String? = null
  private var httpStatus: Int? = null
  private var protocol: String? = null

  private fun report(
    stage: String,
    protocol: Protocol? = null,
    httpStatus: Int? = null,
    bodyBytes: Long? = null,
    exceptionCategory: TicketTransportExceptionCategory? = null,
    failureReason: String? = null,
  ) {
    val startedAt = startedAtNanos ?: return
    val elapsedMs = TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - startedAt).coerceAtLeast(0L)
    val context = attempt ?: TicketAttemptContext("unknown", "unknown")
    val effectiveProtocol = protocol?.toString()?.lowercase() ?: this.protocol
    if (effectiveProtocol != null && effectiveProtocol.isNotBlank()) this.protocol = effectiveProtocol
    val effectiveHttpStatus = httpStatus ?: this.httpStatus
    if (effectiveHttpStatus != null) this.httpStatus = effectiveHttpStatus
    val event = TicketTransportStageEvent(
      stage = stage,
      elapsedMs = elapsedMs,
      protocol = effectiveProtocol,
      phase = context.phase,
      attemptId = context.attemptId,
      lastStage = if (stage == "callFailed") lastStage else null,
      httpStatus = effectiveHttpStatus,
      bodyBytes = bodyBytes,
      exceptionCategory = exceptionCategory,
      failureReason = failureReason,
    )
    lastStage = stage
    runCatching { reportEvent(event) }
    runCatching { reportStage(stage, elapsedMs, effectiveProtocol) }
  }

  override fun callStart(call: Call) {
    startedAtNanos = System.nanoTime()
    attempt = call.request().tag(TicketAttemptContext::class.java)
    report("callStart")
  }

  override fun connectStart(call: Call, inetSocketAddress: InetSocketAddress, proxy: Proxy) = report("connectStart")
  override fun secureConnectStart(call: Call) = report("secureConnectStart")
  override fun secureConnectEnd(call: Call, handshake: Handshake?) = report("secureConnectEnd")
  override fun connectionAcquired(call: Call, connection: Connection) = report("connectionAcquired", connection.protocol())
  override fun requestHeadersEnd(call: Call, request: Request) = report("requestHeadersEnd")
  override fun responseHeadersStart(call: Call) = report("responseHeadersStart")
  override fun responseHeadersEnd(call: Call, response: Response) =
    report("responseHeadersEnd", response.protocol, httpStatus = response.code)
  override fun responseBodyStart(call: Call) = report("responseBodyStart")
  override fun responseBodyEnd(call: Call, byteCount: Long) = report("responseBodyEnd", bodyBytes = byteCount)
  override fun callEnd(call: Call) = report("callEnd")
  override fun callFailed(call: Call, ioe: IOException) = report(
    "callFailed",
    exceptionCategory = classifyTicketTransportExceptionCategory(ioe),
    failureReason = classifyTicketTransportFailure(ioe),
  )
}

/** One transport policy for production and tests; tests may only add a trusted TLS socket factory. */
internal fun newTicketHttpClientBuilder(
  reportEvent: (TicketTransportStageEvent) -> Unit = { event -> emitTicketTransportStage(event) },
  budget: TicketTransportBudget = defaultTicketTransportBudget,
  reportStage: (String, Long, String?) -> Unit = { _, _, _ -> },
): OkHttpClient.Builder = OkHttpClient.Builder()
  .callTimeout(budget.callTimeoutMs, TimeUnit.MILLISECONDS)
  .connectTimeout(budget.connectTimeoutMs, TimeUnit.MILLISECONDS)
  .readTimeout(budget.readTimeoutMs, TimeUnit.MILLISECONDS)
  .writeTimeout(budget.writeTimeoutMs, TimeUnit.MILLISECONDS)
  .retryOnConnectionFailure(false)
  .followRedirects(false)
  .followSslRedirects(false)
  .eventListenerFactory(object : EventListener.Factory {
    override fun create(call: Call): EventListener = TicketTransportStageListener(reportEvent, reportStage)
  })

/** Only explicit widget bootstrap uses HTTPS; normal launcher/offline Text paths never call this. */
internal class NanoflowWidgetBootstrapTickets(
  private val now: () -> Long = System::currentTimeMillis,
  private val endpoint: String = defaultTicketEndpoint(),
  private val client: OkHttpClient = sharedTicketHttpClient,
  private val totalTimeoutMs: Long = defaultTicketTransportBudget.totalTimeoutMs,
  private val send: (suspend (String) -> String)? = null,
) {
  private data class Cached(val scope: WidgetBridgeContext, val id: String, val opaque: String, val expiresAt: Long)
  private class HostGate {
    val mutex = Mutex()
    var users = 0
  }

  private val cache = linkedMapOf<ScopeKey, Cached>()
  private val cacheLock = Any()
  private val gates = mutableMapOf<ScopeKey, HostGate>()
  private val gateLock = Any()

  suspend fun attach(scope: WidgetBridgeContext, isCurrent: suspend () -> Boolean): WidgetBridgeContext =
    withTimeoutOrNull(totalTimeoutMs) { attachWithinDeadline(scope, isCurrent) }
      ?: throw NanoflowWidgetBootstrapTicketUnavailable(TICKET_REASON_DEADLINE)

  private suspend fun attachWithinDeadline(scope: WidgetBridgeContext, isCurrent: suspend () -> Boolean): WidgetBridgeContext =
    withHostGate(scope) {
      requireCurrentAttempt(scope, isCurrent)
      val key = scope.key()
      val cached = synchronized(cacheLock) {
        cache[key]?.takeIf { it.scope == scope && it.expiresAt > now() + RENEWAL_MARGIN_MS }
      }
      val ticket = cached ?: try {
        val id = UUID.randomUUID().toString()
        val body = requestBody(scope, id)
        val rawResponse = send?.invoke(body)
          ?: postTicketRequest(body, endpoint, client, scope.bootstrapPhase)
        val response = Json.parseToJsonElement(rawResponse).jsonObject
        validateResponse(response, scope, id)
      } catch (cancelled: CancellationException) {
        throw cancelled
      } catch (unavailable: NanoflowWidgetBootstrapTicketUnavailable) {
        throw unavailable
      } catch (_: Exception) {
        throw NanoflowWidgetBootstrapTicketUnavailable(TICKET_REASON_RESPONSE_SHAPE)
      }
      requireCurrentAttempt(scope, isCurrent)
      synchronized(cacheLock) {
        val at = now()
        cache.entries.removeAll { it.value.expiresAt <= at }
        if (cache.size >= MAX_CACHE_ENTRIES && !cache.containsKey(key)) cache.remove(cache.keys.first())
        cache[key] = ticket
      }
      scope.copy(bootstrapTicket = ticket.opaque, bootstrapTicketId = ticket.id)
    }

  private suspend fun requireCurrentAttempt(scope: WidgetBridgeContext, isCurrent: suspend () -> Boolean) {
    if (!isCurrent() || scope.bootstrapActionExpiresAtMs?.let { now() >= it } == true) {
      throw NanoflowWidgetBootstrapTicketUnavailable(TICKET_REASON_STALE)
    }
  }

  private suspend fun <T> withHostGate(scope: WidgetBridgeContext, block: suspend () -> T): T {
    val key = scope.key()
    val gate = synchronized(gateLock) {
      gates[key]?.also { it.users += 1 } ?: HostGate().also { it.users = 1; gates[key] = it }
    }
    var locked = false
    try {
      gate.mutex.lock()
      locked = true
      return block()
    } finally {
      if (locked) gate.mutex.unlock()
      synchronized(gateLock) {
        gate.users -= 1
        if (gate.users == 0) gates.remove(key, gate)
      }
    }
  }

  private fun validateResponse(row: JsonObject, scope: WidgetBridgeContext, id: String): Cached {
    fun field(name: String) = row[name]?.jsonPrimitive?.contentOrNull
    val opaque = field("ticket") ?: throw NanoflowWidgetBootstrapTicketUnavailable(TICKET_REASON_RESPONSE_TICKET)
    val expiry = row["expiresAtMs"]?.jsonPrimitive?.longOrNull
      ?: throw NanoflowWidgetBootstrapTicketUnavailable(TICKET_REASON_RESPONSE_EXPIRY)
    val at = now()
    if (row["ok"]?.jsonPrimitive?.booleanOrNull != true ||
      row["protocolVersion"]?.jsonPrimitive?.intOrNull != PROTOCOL_VERSION) {
      throw NanoflowWidgetBootstrapTicketUnavailable(TICKET_REASON_RESPONSE_PROTOCOL)
    }
    if (field("ticketId") != id || field("phase") != scope.bootstrapPhase || field("deviceId") != scope.deviceId ||
      field("installationId") != scope.installationId || field("hostInstanceId") != scope.hostInstanceId ||
      field("bootstrapNonce") != scope.bootstrapNonce || field("instanceId") != scope.instanceId ||
      field("originOwnerUserId") != scope.originOwnerUserId) {
      throw NanoflowWidgetBootstrapTicketUnavailable(TICKET_REASON_RESPONSE_IDENTITY)
    }
    if (expiry <= at + RENEWAL_MARGIN_MS || expiry > at + TICKET_TTL_MS + MAX_SERVER_CLOCK_SKEW_MS) {
      throw NanoflowWidgetBootstrapTicketUnavailable(TICKET_REASON_RESPONSE_EXPIRY)
    }
    if (!ticketShape.matches(opaque)) {
      throw NanoflowWidgetBootstrapTicketUnavailable(TICKET_REASON_RESPONSE_TICKET)
    }
    // Server enforces exact TTL; tolerate small device clock skew without extending local reuse.
    return Cached(scope, id, opaque, minOf(expiry, at + TICKET_TTL_MS))
  }

  internal fun requestBody(scope: WidgetBridgeContext, id: String): String = buildJsonObject {
    put("action", "issue"); put("ticketId", id); put("deviceId", scope.deviceId)
    put("installationId", scope.installationId); put("deviceSecret", scope.deviceSecret)
    put("phase", scope.bootstrapPhase); put("hostInstanceId", scope.hostInstanceId)
    put("bootstrapNonce", scope.bootstrapNonce); put("instanceId", scope.instanceId)
    put("sizeBucket", scope.sizeBucket); put("clientVersion", scope.clientVersion)
    put("pendingPushToken", scope.pendingPushToken); put("originOwnerUserId", scope.originOwnerUserId)
  }.toString()

  companion object {
    internal val sharedTicketHttpClient: OkHttpClient = newTicketHttpClientBuilder().build()
    val runtime = NanoflowWidgetBootstrapTickets()
    private val ticketShape = Regex("^v1\\.[A-Za-z0-9_-]{16}\\.[A-Za-z0-9_-]{22,12000}$")
  }
}

private fun WidgetBridgeContext.key(): ScopeKey = ScopeKey(installationId, deviceId, hostInstanceId)

private fun defaultTicketEndpoint(): String =
  BuildConfig.NANOFLOW_SUPABASE_URL.trimEnd('/') + TICKET_PATH

private fun ticketTelemetryPhase(phase: String?): String = when (phase) {
  NanoflowBootstrapContract.PHASE_OWNER_CONTEXT -> NanoflowBootstrapContract.PHASE_OWNER_CONTEXT
  NanoflowBootstrapContract.PHASE_REGISTER -> NanoflowBootstrapContract.PHASE_REGISTER
  else -> "unknown"
}

/** Pinned origin, no redirects, bounded request/response and call/connect/read/write waits. Never sends a user token. */
private suspend fun postTicketRequest(
  body: String,
  endpoint: String,
  client: OkHttpClient,
  phase: String?,
): String {
  val bytes = body.toByteArray(Charsets.UTF_8)
  if (bytes.size > MAX_REQUEST_BYTES) {
    throw NanoflowWidgetBootstrapTicketUnavailable(TICKET_REASON_REQUEST_TOO_LARGE)
  }
  val target = endpoint.toHttpUrlOrNull()
    ?: throw NanoflowWidgetBootstrapTicketUnavailable(TICKET_REASON_ENDPOINT)
  if (!target.isHttps || target.username.isNotEmpty() || target.password.isNotEmpty() ||
    target.query != null || target.fragment != null || target.encodedPath != TICKET_PATH) {
    throw NanoflowWidgetBootstrapTicketUnavailable(TICKET_REASON_ENDPOINT)
  }
  val attempt = TicketAttemptContext(
    phase = ticketTelemetryPhase(phase),
    attemptId = UUID.randomUUID().toString(),
  )
  val request = Request.Builder()
    .url(target)
    .post(bytes.toRequestBody(JSON_CONTENT_TYPE.toMediaType()))
    .header("Cache-Control", "no-store")
    .tag(TicketAttemptContext::class.java, attempt)
    .build()
  return client.newCall(request).awaitTicketResponse()
}

private suspend fun Call.awaitTicketResponse(): String = suspendCancellableCoroutine { continuation ->
  continuation.invokeOnCancellation { cancel() }
  enqueue(object : Callback {
    override fun onFailure(call: Call, error: IOException) {
      continuation.failTicket(classifyTicketTransportFailure(error))
    }

    override fun onResponse(call: Call, response: Response) {
      response.use { received ->
        if (!continuation.isActive) return@use
        if (!received.isSuccessful) {
          continuation.failTicket(ticketHttpStatusReason(received.code))
          return@use
        }
        val body = received.body
        if (body == null) {
          continuation.failTicket(TICKET_REASON_RESPONSE_SHAPE)
          return@use
        }
        val text = try {
          body.readBoundedUtf8()
        } catch (unavailable: NanoflowWidgetBootstrapTicketUnavailable) {
          continuation.failTicket(unavailable.reason)
          return@use
        } catch (transport: IOException) {
          continuation.failTicket(classifyTicketTransportFailure(transport))
          return@use
        } catch (_: Exception) {
          continuation.failTicket(TICKET_REASON_RESPONSE_SHAPE)
          return@use
        }
        continuation.succeedTicket(text)
      }
    }
  })
}

private fun ResponseBody.readBoundedUtf8(): String {
  if (contentLength() > MAX_RESPONSE_BYTES) {
    throw NanoflowWidgetBootstrapTicketUnavailable(TICKET_REASON_RESPONSE_TOO_LARGE)
  }
  val source = source()
  val buffer = Buffer()
  var total = 0L
  while (true) {
    val remaining = (MAX_RESPONSE_BYTES + 1L - total).coerceAtLeast(1L)
    val read = source.read(buffer, minOf(8_192L, remaining))
    if (read == -1L) break
    total += read
    if (total > MAX_RESPONSE_BYTES) {
      throw NanoflowWidgetBootstrapTicketUnavailable(TICKET_REASON_RESPONSE_TOO_LARGE)
    }
  }
  return buffer.readUtf8()
}

private fun CancellableContinuation<String>.failTicket(reason: String) {
  if (isActive) resumeWithException(NanoflowWidgetBootstrapTicketUnavailable(reason))
}

private fun CancellableContinuation<String>.succeedTicket(value: String) {
  if (isActive) resume(value)
}
