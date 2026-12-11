package app.nanoflow.host

import java.io.InputStream
import java.net.HttpURLConnection
import java.net.URI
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
  val hostInstanceId: String,
  val sizeBucket: String,
  val operationId: String,
)

internal const val MAX_WIDGET_UNINSTALL_RESPONSE_BYTES = 16 * 1024
private const val WIDGET_UNINSTALL_PATH = "functions/v1/widget-uninstall"
private val uninstallResponseJson = Json { ignoreUnknownKeys = true }

/** HTTPS-only origin: no credentials, query, fragment, or path. */
internal fun normalizeUninstallOrigin(raw: String?): String? {
  val value = raw?.trim()?.trimEnd('/') ?: return null
  if (value.isEmpty()) return null
  val uri = runCatching { URI(value) }.getOrNull() ?: return null
  if (!uri.scheme.equals("https", ignoreCase = true)) return null
  if (uri.host.isNullOrBlank()) return null
  if (uri.userInfo != null || uri.query != null || uri.fragment != null) return null
  val path = uri.path.orEmpty()
  if (path.isNotEmpty() && path != "/") return null
  return value
}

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

internal class NanoflowWidgetUninstallHttpTransport : NanoflowWidgetUninstallRemote {
  private val json = Json {
    ignoreUnknownKeys = true
    encodeDefaults = true
  }

  override suspend fun execute(
    intent: NanoflowWidgetUninstallIntent,
    credential: NanoflowWidgetUninstallCredential,
  ): NanoflowWidgetUninstallRemoteResult = withContext(Dispatchers.IO) {
    if (credential.apiOrigin != intent.apiOrigin ||
      credential.widgetToken.isBlank() || credential.deviceSecret.isBlank()
    ) {
      return@withContext NanoflowWidgetUninstallRemoteResult.Terminal("INVALID_UNINSTALL_CREDENTIAL")
    }
    val origin = normalizeUninstallOrigin(intent.apiOrigin)
      ?: return@withContext NanoflowWidgetUninstallRemoteResult.Terminal("UNTRUSTED_API_ORIGIN")
    val body = json.encodeToString(
      WidgetUninstallRequest.serializer(),
      WidgetUninstallRequest(
        action = "uninstall-instance",
        deviceId = intent.deviceId,
        installationId = intent.installationId,
        deviceSecret = credential.deviceSecret,
        platform = BuildConfig.NANOFLOW_WIDGET_PLATFORM,
        bindingGeneration = intent.bindingGeneration,
        instanceId = intent.instanceId,
        hostInstanceId = intent.hostInstanceId,
        sizeBucket = intent.sizeBucket,
        operationId = intent.operationId,
      ),
    )
    val connection = try {
      (URL("$origin/$WIDGET_UNINSTALL_PATH").openConnection() as HttpURLConnection).apply {
        requestMethod = "POST"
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
      return@withContext NanoflowWidgetUninstallRemoteResult.Retryable("TRANSPORT_ERROR")
    }
    try {
      connection.outputStream.bufferedWriter(Charsets.UTF_8).use { it.write(body) }
      val statusCode = connection.responseCode
      val text = readBoundedBody(connection, statusCode)
      if (text == null) {
        NanoflowWidgetUninstallRemoteResult.Terminal("RESPONSE_TOO_LARGE", statusCode)
      } else {
        classifyUninstallResponse(statusCode, text)
      }
    } catch (error: CancellationException) {
      throw error
    } catch (error: Throwable) {
      NanoflowWidgetUninstallRemoteResult.Retryable("TRANSPORT_ERROR")
    } finally {
      connection.disconnect()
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
