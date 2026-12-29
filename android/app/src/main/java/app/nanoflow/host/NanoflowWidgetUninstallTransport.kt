package app.nanoflow.host

import android.content.Context
import java.io.InputStream
import java.net.HttpURLConnection
import java.net.URL
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.jsonPrimitive

internal sealed interface NanoflowWidgetUninstallRemoteResult {
  data object Uninstalled : NanoflowWidgetUninstallRemoteResult
  data object AlreadyUninstalled : NanoflowWidgetUninstallRemoteResult
  data class Retryable(val code: String, val statusCode: Int? = null) : NanoflowWidgetUninstallRemoteResult
  data class Terminal(val code: String, val statusCode: Int? = null) : NanoflowWidgetUninstallRemoteResult
}

internal fun interface NanoflowWidgetUninstallRemote {
  suspend fun execute(
    intent: NanoflowWidgetUninstallIntent,
    credential: NanoflowWidgetUninstallCredential,
  ): NanoflowWidgetUninstallRemoteResult
}

@Serializable
private data class WidgetUninstallRequest(
  val action: String,
  val deviceId: String,
  val installationId: String,
  val deviceSecret: String,
  val platform: String,
  val bindingGeneration: Int,
  val instanceId: String,
  val activationId: String? = null,
  val hostInstanceId: String,
  val sizeBucket: String,
  val operationId: String,
)

internal const val MAX_WIDGET_UNINSTALL_RESPONSE_BYTES = 16 * 1024
private const val WIDGET_UNINSTALL_PATH = "functions/v1/widget-uninstall"
private val uninstallResponseJson = Json { ignoreUnknownKeys = true }
private val uninstallRequestJson = Json {
  ignoreUnknownKeys = true
  encodeDefaults = true
  explicitNulls = false
}

/** Stored uninstall origin must be present and equal the build-time pinned project. */
internal fun normalizeUninstallOrigin(raw: String?): String? =
  NanoflowWidgetEndpointPolicy.resolvePinnedOrigin(raw, BuildConfig.NANOFLOW_SUPABASE_URL)

internal fun classifyUninstallResponse(
  statusCode: Int,
  body: String,
): NanoflowWidgetUninstallRemoteResult {
  val parsed = runCatching { uninstallResponseJson.parseToJsonElement(body) as? JsonObject }.getOrNull()
  val code = parsed?.get("code")?.let { runCatching { it.jsonPrimitive.content }.getOrNull() }
  val ok = parsed?.get("ok")?.let { runCatching { it.jsonPrimitive.booleanOrNull }.getOrNull() } == true
  val uninstalled =
    parsed?.get("uninstalled")?.let { runCatching { it.jsonPrimitive.booleanOrNull }.getOrNull() } == true
  val already =
    parsed?.get("alreadyUninstalled")?.let { runCatching { it.jsonPrimitive.booleanOrNull }.getOrNull() } == true
  return when {
    statusCode in 300..399 -> NanoflowWidgetUninstallRemoteResult.Terminal("UNTRUSTED_REDIRECT", statusCode)
    statusCode in 200..299 && ok && uninstalled -> NanoflowWidgetUninstallRemoteResult.Uninstalled
    statusCode in 200..299 && ok && already -> NanoflowWidgetUninstallRemoteResult.AlreadyUninstalled
    statusCode in 200..299 -> NanoflowWidgetUninstallRemoteResult.Terminal(
      code ?: "INVALID_SUCCESS_RESPONSE",
      statusCode,
    )
    statusCode == 408 || statusCode == 425 || statusCode == 429 || statusCode >= 500 ->
      NanoflowWidgetUninstallRemoteResult.Retryable(code ?: "RETRYABLE_HTTP_$statusCode", statusCode)
    else -> NanoflowWidgetUninstallRemoteResult.Terminal(
      code ?: "UNINSTALL_REJECTED_$statusCode",
      statusCode,
    )
  }
}

private fun logUninstallHttpStage(
  stage: String,
  intent: NanoflowWidgetUninstallIntent,
  fields: Map<String, Any?> = emptyMap(),
) {
  val safeFields = linkedMapOf<String, Any?>(
    "stage" to stage,
    "operationId" to NanoflowWidgetTelemetry.redactId(intent.operationId),
  )
  safeFields.putAll(fields)
  NanoflowWidgetTelemetry.info("widget_uninstall_http_$stage", safeFields)
}

private fun NanoflowWidgetUninstallRemoteResult.telemetryOutcome(): String = when (this) {
  NanoflowWidgetUninstallRemoteResult.Uninstalled -> "uninstalled"
  NanoflowWidgetUninstallRemoteResult.AlreadyUninstalled -> "already-uninstalled"
  is NanoflowWidgetUninstallRemoteResult.Retryable -> "retryable"
  is NanoflowWidgetUninstallRemoteResult.Terminal -> "terminal"
}

internal class NanoflowWidgetUninstallHttpTransport(
  private val context: Context,
  private val networkAvailable: (Context) -> Boolean = ::hasValidatedDefaultNetwork,
  private val boundary: NanoflowWidgetUninstallHttpBoundary = NanoflowWidgetUninstallHttpBoundary(),
  private val expectedNetwork: NanoflowWidgetUninstallNetworkSnapshot? = null,
) : NanoflowWidgetUninstallRemote {
  override suspend fun execute(
    intent: NanoflowWidgetUninstallIntent,
    credential: NanoflowWidgetUninstallCredential,
  ): NanoflowWidgetUninstallRemoteResult = withContext(Dispatchers.IO) {
    if (!networkAvailable(context) || !isSnapshotCurrent(context, expectedNetwork)) {
      logUninstallNetworkGate("http-preflight", expectedNetwork, matches = false)
      logUninstallHttpStage("finished", intent, mapOf("outcome" to "network-unavailable"))
      return@withContext NanoflowWidgetUninstallRemoteResult.Retryable("NETWORK_UNAVAILABLE")
    }
    logUninstallNetworkGate("http-preflight", expectedNetwork, matches = true)
    if (credential.apiOrigin != intent.apiOrigin ||
      credential.widgetToken.isBlank() || credential.deviceSecret.isBlank()
    ) {
      return@withContext NanoflowWidgetUninstallRemoteResult.Terminal("INVALID_UNINSTALL_CREDENTIAL")
    }
    val origin = normalizeUninstallOrigin(intent.apiOrigin)
      ?: return@withContext NanoflowWidgetUninstallRemoteResult.Terminal("UNTRUSTED_API_ORIGIN")
    val body = buildWidgetUninstallRequestBody(intent, credential)
    val state = NanoflowWidgetUninstallHttpState()
    try {
      boundary.await(state) {
        executeBlocking(intent, credential, origin, body, state)
      }
    } catch (error: NanoflowWidgetUninstallHttpTimeout) {
      logUninstallHttpStage("finished", intent, mapOf("outcome" to "timeout"))
      NanoflowWidgetUninstallRemoteResult.Retryable("TRANSPORT_TIMEOUT")
    } catch (error: NanoflowWidgetUninstallHttpBusy) {
      logUninstallHttpStage("finished", intent, mapOf("outcome" to "transport-busy"))
      NanoflowWidgetUninstallRemoteResult.Retryable("TRANSPORT_BUSY")
    } catch (error: NanoflowWidgetUninstallHttpCancelled) {
      logUninstallHttpStage("finished", intent, mapOf("outcome" to "cancelled"))
      throw CancellationException("widget uninstall HTTP cancelled", error)
    } catch (error: CancellationException) {
      logUninstallHttpStage("finished", intent, mapOf("outcome" to "cancelled"))
      throw error
    } catch (error: Throwable) {
      logUninstallHttpStage(
        "finished",
        intent,
        mapOf("outcome" to "transport-error", "errorType" to error.javaClass.simpleName),
      )
      NanoflowWidgetUninstallRemoteResult.Retryable("TRANSPORT_ERROR")
    }
  }

  private fun executeBlocking(
    intent: NanoflowWidgetUninstallIntent,
    credential: NanoflowWidgetUninstallCredential,
    origin: String,
    body: String,
    state: NanoflowWidgetUninstallHttpState,
  ): NanoflowWidgetUninstallRemoteResult {
    if (state.isCancelled()) throw NanoflowWidgetUninstallHttpCancelled()
    if (!isSnapshotCurrent(context, expectedNetwork)) {
      logUninstallNetworkGate("http-open", expectedNetwork, matches = false)
      return NanoflowWidgetUninstallRemoteResult.Retryable("NETWORK_UNAVAILABLE")
    }
    logUninstallNetworkGate("http-open", expectedNetwork, matches = true)
    logUninstallHttpStage("started", intent)
    val connection = try {
      (URL("$origin/$WIDGET_UNINSTALL_PATH").openConnection() as HttpURLConnection).apply {
        requestMethod = "POST"
        instanceFollowRedirects = false
        connectTimeout = 10_000
        readTimeout = 10_000
        doOutput = true
        useCaches = false
        defaultUseCaches = false
        setRequestProperty("Content-Type", "application/json")
        setRequestProperty("Authorization", "Bearer ${credential.widgetToken}")
        setRequestProperty("Cache-Control", "no-store")
        setRequestProperty("Pragma", "no-cache")
        setRequestProperty("x-widget-platform", BuildConfig.NANOFLOW_WIDGET_PLATFORM)
        setRequestProperty("x-widget-client-version", BuildConfig.NANOFLOW_WIDGET_CLIENT_VERSION)
      }
    } catch (error: Throwable) {
      logUninstallHttpStage(
        "finished",
        intent,
        mapOf("outcome" to "open-error", "errorType" to error.javaClass.simpleName),
      )
      return NanoflowWidgetUninstallRemoteResult.Retryable("TRANSPORT_ERROR")
    }
    try {
      if (!state.publish(connection)) throw NanoflowWidgetUninstallHttpCancelled()
      if (!isSnapshotCurrent(context, expectedNetwork)) {
        logUninstallNetworkGate("http-write", expectedNetwork, matches = false)
        return NanoflowWidgetUninstallRemoteResult.Retryable("NETWORK_UNAVAILABLE")
      }
      logUninstallNetworkGate("http-write", expectedNetwork, matches = true)
      logUninstallHttpStage("connection-opened", intent)
      logUninstallHttpStage("write-started", intent)
      if (state.isCancelled()) throw NanoflowWidgetUninstallHttpCancelled()
      connection.outputStream.bufferedWriter(Charsets.UTF_8).use { it.write(body) }
      logUninstallHttpStage("write-finished", intent)
      logUninstallHttpStage("response-wait-started", intent)
      val statusCode = connection.responseCode
      logUninstallHttpStage("response-received", intent, mapOf("statusCode" to statusCode))
      val text = if (statusCode in 300..399) "" else readBoundedBody(connection, statusCode)
      val result = if (text == null) {
        NanoflowWidgetUninstallRemoteResult.Terminal("RESPONSE_TOO_LARGE", statusCode)
      } else {
        classifyUninstallResponse(statusCode, text)
      }
      logUninstallHttpStage(
        "finished",
        intent,
        mapOf("statusCode" to statusCode, "outcome" to result.telemetryOutcome()),
      )
      return result
    } catch (error: NanoflowWidgetUninstallHttpCancelled) {
      logUninstallHttpStage("finished", intent, mapOf("outcome" to "cancelled"))
      throw error
    } catch (error: Throwable) {
      logUninstallHttpStage(
        "finished",
        intent,
        mapOf("outcome" to "transport-error", "errorType" to error.javaClass.simpleName),
      )
      return NanoflowWidgetUninstallRemoteResult.Retryable("TRANSPORT_ERROR")
    } finally {
      if (state.release(connection)) {
        logUninstallHttpStage("disconnect-started", intent)
        runCatching { connection.disconnect() }
        logUninstallHttpStage("disconnect", intent)
      }
    }
  }

  private fun readBoundedBody(connection: HttpURLConnection, statusCode: Int): String? {
    val stream: InputStream =
      if (statusCode >= 400) connection.errorStream ?: return "" else connection.inputStream
    return stream.use { input ->
      val buffer = ByteArray(MAX_WIDGET_UNINSTALL_RESPONSE_BYTES + 1)
      var total = 0
      while (total < buffer.size) {
        val read = input.read(buffer, total, buffer.size - total)
        if (read < 0) break
        total += read
      }
      if (total > MAX_WIDGET_UNINSTALL_RESPONSE_BYTES) null else String(buffer, 0, total, Charsets.UTF_8)
    }
  }
}

internal fun buildWidgetUninstallRequestBody(
  intent: NanoflowWidgetUninstallIntent,
  credential: NanoflowWidgetUninstallCredential,
): String = uninstallRequestJson.encodeToString(
  WidgetUninstallRequest.serializer(),
  WidgetUninstallRequest(
    action = "uninstall-instance",
    deviceId = intent.deviceId,
    installationId = intent.installationId,
    deviceSecret = credential.deviceSecret,
    platform = BuildConfig.NANOFLOW_WIDGET_PLATFORM,
    bindingGeneration = intent.bindingGeneration,
    instanceId = intent.instanceId,
    activationId = intent.activationId?.takeIf { it.isNotBlank() },
    hostInstanceId = intent.hostInstanceId,
    sizeBucket = intent.sizeBucket,
    operationId = intent.operationId,
  ),
)
