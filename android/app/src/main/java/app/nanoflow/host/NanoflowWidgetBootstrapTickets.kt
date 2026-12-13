package app.nanoflow.host

import kotlinx.coroutines.CancellableContinuation
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.json.*
import okhttp3.Call
import okhttp3.Callback
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import okhttp3.ResponseBody
import okio.Buffer
import java.io.IOException
import java.util.UUID
import java.util.concurrent.TimeUnit
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException

private const val TICKET_PATH = "/functions/v1/widget-bootstrap-ticket"
private const val TOTAL_TIMEOUT_MS = 1_800L
private const val CONNECT_TIMEOUT_MS = 750L
private const val IO_TIMEOUT_MS = 750L
private const val MAX_REQUEST_BYTES = 16_384
private const val MAX_RESPONSE_BYTES = 16_384
private const val MAX_CACHE_ENTRIES = 64
private const val RENEWAL_MARGIN_MS = 5_000L
private const val PROTOCOL_VERSION = 3
private const val TICKET_TTL_MS = 300_000L
private const val MAX_SERVER_CLOCK_SKEW_MS = 15_000L
private const val JSON_CONTENT_TYPE = "application/json; charset=utf-8"

private data class ScopeKey(val installationId: String, val deviceId: String, val hostInstanceId: String)

/** No raw transport/error body is exposed to telemetry or UI. */
internal class NanoflowWidgetBootstrapTicketUnavailable : IllegalStateException("Widget bootstrap ticket unavailable")

/** One transport policy for production and tests; tests may only add a trusted TLS socket factory. */
internal fun newTicketHttpClientBuilder(): OkHttpClient.Builder = OkHttpClient.Builder()
  .callTimeout(TOTAL_TIMEOUT_MS, TimeUnit.MILLISECONDS)
  .connectTimeout(CONNECT_TIMEOUT_MS, TimeUnit.MILLISECONDS)
  .readTimeout(IO_TIMEOUT_MS, TimeUnit.MILLISECONDS)
  .writeTimeout(IO_TIMEOUT_MS, TimeUnit.MILLISECONDS)
  .retryOnConnectionFailure(false)
  .followRedirects(false)
  .followSslRedirects(false)

/** Only explicit widget bootstrap uses HTTPS; normal launcher/offline Text paths never call this. */
internal class NanoflowWidgetBootstrapTickets(
  private val now: () -> Long = System::currentTimeMillis,
  private val endpoint: String = defaultTicketEndpoint(),
  private val client: OkHttpClient = sharedTicketHttpClient,
  private val send: suspend (String) -> String = { body -> postTicketRequest(body, endpoint, client) },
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
    withTimeoutOrNull(TOTAL_TIMEOUT_MS) { attachWithinDeadline(scope, isCurrent) }
      ?: throw NanoflowWidgetBootstrapTicketUnavailable()

  private suspend fun attachWithinDeadline(scope: WidgetBridgeContext, isCurrent: suspend () -> Boolean): WidgetBridgeContext =
    withHostGate(scope) {
      if (!isCurrent()) throw NanoflowWidgetBootstrapTicketUnavailable()
      val key = scope.key()
      val cached = synchronized(cacheLock) {
        cache[key]?.takeIf { it.scope == scope && it.expiresAt > now() + RENEWAL_MARGIN_MS }
      }
      val ticket = cached ?: try {
        val id = UUID.randomUUID().toString()
        val response = Json.parseToJsonElement(send(requestBody(scope, id))).jsonObject
        validateResponse(response, scope, id)
      } catch (cancelled: CancellationException) {
        throw cancelled
      } catch (_: Exception) {
        throw NanoflowWidgetBootstrapTicketUnavailable()
      }
      if (!isCurrent()) throw NanoflowWidgetBootstrapTicketUnavailable()
      synchronized(cacheLock) {
        val at = now()
        cache.entries.removeAll { it.value.expiresAt <= at }
        if (cache.size >= MAX_CACHE_ENTRIES && !cache.containsKey(key)) cache.remove(cache.keys.first())
        cache[key] = ticket
      }
      scope.copy(bootstrapTicket = ticket.opaque, bootstrapTicketId = ticket.id)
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
    val opaque = field("ticket") ?: throw NanoflowWidgetBootstrapTicketUnavailable()
    val expiry = row["expiresAtMs"]?.jsonPrimitive?.longOrNull ?: throw NanoflowWidgetBootstrapTicketUnavailable()
    val at = now()
    if (row["ok"]?.jsonPrimitive?.booleanOrNull != true || row["protocolVersion"]?.jsonPrimitive?.intOrNull != PROTOCOL_VERSION ||
      field("ticketId") != id || field("phase") != scope.bootstrapPhase || field("deviceId") != scope.deviceId ||
      field("installationId") != scope.installationId || field("hostInstanceId") != scope.hostInstanceId ||
      field("bootstrapNonce") != scope.bootstrapNonce || field("instanceId") != scope.instanceId ||
      field("originOwnerUserId") != scope.originOwnerUserId || expiry <= at + RENEWAL_MARGIN_MS ||
      expiry > at + TICKET_TTL_MS + MAX_SERVER_CLOCK_SKEW_MS || !ticketShape.matches(opaque)) {
      throw NanoflowWidgetBootstrapTicketUnavailable()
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

/** Pinned origin, no redirects, bounded request/response and call/connect/read/write waits. Never sends a user token. */
private suspend fun postTicketRequest(body: String, endpoint: String, client: OkHttpClient): String {
  val bytes = body.toByteArray(Charsets.UTF_8)
  if (bytes.size > MAX_REQUEST_BYTES) throw NanoflowWidgetBootstrapTicketUnavailable()
  val target = endpoint.toHttpUrlOrNull() ?: throw NanoflowWidgetBootstrapTicketUnavailable()
  if (!target.isHttps || target.username.isNotEmpty() || target.password.isNotEmpty() ||
    target.query != null || target.fragment != null || target.encodedPath != TICKET_PATH) {
    throw NanoflowWidgetBootstrapTicketUnavailable()
  }
  val request = Request.Builder()
    .url(target)
    .post(bytes.toRequestBody(JSON_CONTENT_TYPE.toMediaType()))
    .header("Cache-Control", "no-store")
    .build()
  return client.newCall(request).awaitTicketResponse()
}

private suspend fun Call.awaitTicketResponse(): String = suspendCancellableCoroutine { continuation ->
  continuation.invokeOnCancellation { cancel() }
  enqueue(object : Callback {
    override fun onFailure(call: Call, error: IOException) {
      continuation.failTicket()
    }

    override fun onResponse(call: Call, response: Response) {
      response.use { received ->
        if (!continuation.isActive) return@use
        if (!received.isSuccessful) {
          continuation.failTicket()
          return@use
        }
        val body = received.body
        if (body == null) {
          continuation.failTicket()
          return@use
        }
        val text = try {
          body.readBoundedUtf8()
        } catch (_: Exception) {
          continuation.failTicket()
          return@use
        }
        continuation.succeedTicket(text)
      }
    }
  })
}

private fun ResponseBody.readBoundedUtf8(): String {
  if (contentLength() > MAX_RESPONSE_BYTES) throw NanoflowWidgetBootstrapTicketUnavailable()
  val source = source()
  val buffer = Buffer()
  var total = 0L
  while (true) {
    val remaining = (MAX_RESPONSE_BYTES + 1L - total).coerceAtLeast(1L)
    val read = source.read(buffer, minOf(8_192L, remaining))
    if (read == -1L) break
    total += read
    if (total > MAX_RESPONSE_BYTES) throw NanoflowWidgetBootstrapTicketUnavailable()
  }
  return buffer.readUtf8()
}

private fun CancellableContinuation<String>.failTicket() {
  if (isActive) resumeWithException(NanoflowWidgetBootstrapTicketUnavailable())
}

private fun CancellableContinuation<String>.succeedTicket(value: String) {
  if (isActive) resume(value)
}
