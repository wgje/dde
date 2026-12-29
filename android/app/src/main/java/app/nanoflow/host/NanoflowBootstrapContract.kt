package app.nanoflow.host

import android.net.Uri

enum class NanoFlowEntrySource(val queryValue: String) {
  TWA("twa"),
  WIDGET("widget"),
}

enum class NanoFlowLaunchIntent(val queryValue: String) {
  OPEN_WORKSPACE("open-workspace"),
  OPEN_FOCUS_TOOLS("open-focus-tools"),
  OPEN_BLACKBOX_RECORDER("open-blackbox-recorder"),
  // 蓝图 UI 的大门模式按钮：1-tap 直接在应用侧执行标记；若应用不识别则降级为打开 Focus Tools。
  MARK_GATE_READ("mark-gate-read"),
  MARK_GATE_COMPLETE("mark-gate-complete"),
}

/**
 * 大门 1-tap 动作对应的后端 wire 值。与 widget-black-box-action 边缘函数期望的
 * `action` 字段一一对应；也被 receiver 侧在「深链回退」时用于映射到 MARK_GATE_* 意图。
 * READ 表示短时缄默，未完成条目会在冷却期后再次进入 Gate。
 */
enum class BlackBoxEntryAction(val wireValue: String) {
  READ("read"),
  COMPLETE("complete"),
}

data class WidgetBridgeContext(
  val installationId: String,
  val deviceId: String,
  val deviceSecret: String,
  val clientVersion: String,
  val instanceId: String,
  val hostInstanceId: String,
  val bootstrapNonce: String,
  val sizeBucket: String,
  val pendingPushToken: String?,
  val bootstrapPhase: String? = null,
  val originOwnerUserId: String? = null,
  val bootstrapTicket: String? = null,
  val bootstrapTicketId: String? = null,
  val bootstrapActionExpiresAtMs: Long? = null,
)

internal data class WidgetLaunchUriSummary(
  val isBootstrap: Boolean,
  val hasBootstrapTicket: Boolean,
  val hasCacheBust: Boolean,
  val hasServiceWorkerBypass: Boolean,
  val bootstrapPhase: String?,
  val routePath: String?,
)
data class WidgetBootstrapPayload(
  val widgetToken: String,
  val installationId: String,
  val deviceId: String,
  val supabaseUrl: String?,
  val bindingGeneration: Int,
  val expiresAt: String,
  val bootstrapNonce: String,
  val instanceId: String?,
  val hostInstanceId: String,
  val bootstrapPhase: String? = null,
  val ownerUserId: String? = null,
  val widgetActivationId: String? = null,
)

/** Authenticated owner reported by the web before the register phase. Never a credential. */
internal data class WidgetOwnerContextPayload(
  val installationId: String,
  val deviceId: String,
  val hostInstanceId: String,
  val bootstrapNonce: String,
  val ownerUserId: String,
  val instanceId: String?,
)

internal const val CALLBACK_TELEMETRY_PHASE_LEGACY = "legacy"
internal const val CALLBACK_TELEMETRY_PHASE_UNKNOWN = "unknown"

object NanoflowBootstrapContract {
  const val PHASE_OWNER_CONTEXT = "owner-context"
  const val PHASE_REGISTER = "register"
  private val canonicalUuid =
    Regex("^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$")
  private const val DEFAULT_HASH_ROUTE = "/projects"
  private const val PARAM_TOP_LEVEL_CACHE_BUST = "ts"
  const val CALLBACK_SCHEME = "nanoflow-widget"
  const val CALLBACK_HOST = "bootstrap"
  const val PARAM_WIDGET_BOOTSTRAP = "widgetBootstrap"
  const val PARAM_CALLBACK_URI = "widgetBootstrapReturnUri"
  const val PARAM_INSTALLATION_ID = "widgetInstallationId"
  const val PARAM_DEVICE_ID = "widgetDeviceId"
  const val PARAM_DEVICE_SECRET = "widgetDeviceSecret"
  const val PARAM_CLIENT_VERSION = "widgetClientVersion"
  const val PARAM_INSTANCE_ID = "widgetInstanceId"
  const val PARAM_HOST_INSTANCE_ID = "widgetHostInstanceId"
  const val PARAM_BOOTSTRAP_NONCE = "widgetBootstrapNonce"
  const val PARAM_BOOTSTRAP_PHASE = "widgetBootstrapPhase"
  const val PARAM_OWNER_USER_ID = "widgetOwnerUserId"
  const val PARAM_ORIGIN_OWNER_USER_ID = "widgetOriginOwnerUserId"
  const val PARAM_SERVICE_WORKER_BYPASS = "ngsw-bypass"
  const val PARAM_BOOTSTRAP_TICKET = "widgetBootstrapTicket"
  const val PARAM_BOOTSTRAP_TICKET_ID = "widgetBootstrapTicketId"
  const val PARAM_BOOTSTRAP_ACTION_EXPIRES_AT = "widgetBootstrapActionExpiresAtMs"
  const val PARAM_WIDGET_UNINSTALL_FENCE = "widgetUninstallFence"
  const val PARAM_WIDGET_ACTIVATION_ID = "widgetActivationId"
  const val PARAM_SIZE_BUCKET = "widgetSizeBucket"
  const val PARAM_PENDING_PUSH_TOKEN = "widgetPendingPushToken"
  const val PARAM_WIDGET_TOKEN = "widgetToken"
  const val PARAM_SUPABASE_URL = "widgetSupabaseUrl"
  const val PARAM_BINDING_GENERATION = "bindingGeneration"
  const val PARAM_EXPIRES_AT = "expiresAt"
  // 蓝图 UI 的大门按钮透传：应用侧读取该 query 参数后对对应条目执行 markAsRead / markAsCompleted。
  const val PARAM_GATE_ENTRY_ID = "widgetGateEntryId"

  fun buildLaunchUri(
    entrySource: NanoFlowEntrySource,
    launchIntent: NanoFlowLaunchIntent,
    bridgeContext: WidgetBridgeContext?,
    routeUrl: String? = null,
    gateEntryId: String? = null,
    focusSessionId: String? = null,
  ): Uri {
    val params = linkedMapOf(
      "entry" to entrySource.queryValue,
      "intent" to launchIntent.queryValue,
    )

    if (!gateEntryId.isNullOrBlank()) {
      params[PARAM_GATE_ENTRY_ID] = gateEntryId
    }
    if (bridgeContext == null && entrySource == NanoFlowEntrySource.WIDGET &&
      launchIntent == NanoFlowLaunchIntent.OPEN_WORKSPACE && focusSessionId?.let(canonicalUuid::matches) == true
    ) {
      params["widgetFocusSessionId"] = focusSessionId
    }

    if (bridgeContext != null) {
      params[PARAM_WIDGET_BOOTSTRAP] = "1"
      params[PARAM_CALLBACK_URI] = callbackBaseUri().toString()
      params[PARAM_INSTALLATION_ID] = bridgeContext.installationId
      params[PARAM_DEVICE_ID] = bridgeContext.deviceId
      check(!bridgeContext.bootstrapTicket.isNullOrBlank() &&
        bridgeContext.bootstrapTicketId?.let(canonicalUuid::matches) == true) { "Bootstrap ticket required" }
      params[PARAM_BOOTSTRAP_TICKET] = bridgeContext.bootstrapTicket
      params[PARAM_BOOTSTRAP_TICKET_ID] = checkNotNull(bridgeContext.bootstrapTicketId)
      bridgeContext.bootstrapActionExpiresAtMs?.let { params[PARAM_BOOTSTRAP_ACTION_EXPIRES_AT] = it.toString() }
      params[PARAM_CLIENT_VERSION] = bridgeContext.clientVersion
      params[PARAM_INSTANCE_ID] = bridgeContext.instanceId
      params[PARAM_HOST_INSTANCE_ID] = bridgeContext.hostInstanceId
      params[PARAM_BOOTSTRAP_NONCE] = bridgeContext.bootstrapNonce
      params[PARAM_SIZE_BUCKET] = bridgeContext.sizeBucket
      // Push token travels inside the short-lived ticket, not browser history.
      if (!bridgeContext.bootstrapPhase.isNullOrBlank()) {
        params[PARAM_BOOTSTRAP_PHASE] = bridgeContext.bootstrapPhase
      }
      if (bridgeContext.bootstrapPhase == PHASE_REGISTER) {
        params[PARAM_WIDGET_UNINSTALL_FENCE] = "1"
      }
      if (!bridgeContext.originOwnerUserId.isNullOrBlank()) {
        params[PARAM_ORIGIN_OWNER_USER_ID] = bridgeContext.originOwnerUserId
      }
    }

    val query = params.entries.joinToString("&") { (key, value) ->
      "$key=${Uri.encode(value)}"
    }

    val builder = buildWidgetWorkspaceOrigin(Uri.parse(BuildConfig.NANOFLOW_WEB_ORIGIN))
      .appendQueryParameter(PARAM_TOP_LEVEL_CACHE_BUST, System.currentTimeMillis().toString())
    if (bridgeContext != null) {
      // Only ticket bootstrap bypasses the shell worker. Ordinary offline launches keep their cache path.
      builder.appendQueryParameter(PARAM_SERVICE_WORKER_BYPASS, "")
    }
    return builder
      .encodedFragment("${resolveHashRoutePath(routeUrl)}?$query")
      .build()
  }

  internal fun buildWidgetWorkspaceOrigin(origin: Uri): Uri.Builder = origin.buildUpon().apply {
    // A USB-hosted development build can default to the demo workspace. Widget entry
    // needs the real workspace on this same origin so its login and callback state agree.
    if (origin.scheme == "http" && origin.host.equals("localhost", ignoreCase = true)) {
      appendQueryParameter("workspace", "real")
    }
  }

  internal fun summarizeLaunchUri(uri: Uri): WidgetLaunchUriSummary {
    val fragmentQuery = uri.encodedFragment
      ?.substringAfter('?', missingDelimiterValue = "")
      ?.takeIf { it.isNotBlank() }
      ?.let { Uri.parse("https://bootstrap.invalid/?$it") }
    val bootstrapParams = listOfNotNull(fragmentQuery, uri)
      .firstOrNull { it.getQueryParameter(PARAM_WIDGET_BOOTSTRAP) == "1" }
    val isBootstrap = bootstrapParams != null
    val bootstrapPhase = when (bootstrapParams?.getQueryParameter(PARAM_BOOTSTRAP_PHASE)) {
      PHASE_OWNER_CONTEXT -> PHASE_OWNER_CONTEXT
      PHASE_REGISTER -> PHASE_REGISTER
      else -> null
    }
    val routePath = uri.fragment
      ?.substringBefore('?')
      ?.substringBefore('#')
      ?.takeIf { it.startsWith("/projects") }

    return WidgetLaunchUriSummary(
      isBootstrap = isBootstrap,
      hasBootstrapTicket = bootstrapParams
        ?.getQueryParameter(PARAM_BOOTSTRAP_TICKET)
        ?.isNotBlank() == true,
      hasCacheBust = uri.getQueryParameter(PARAM_TOP_LEVEL_CACHE_BUST)?.isNotBlank() == true,
      hasServiceWorkerBypass = uri.queryParameterNames.contains(PARAM_SERVICE_WORKER_BYPASS),
      bootstrapPhase = bootstrapPhase.takeIf { isBootstrap },
      routePath = routePath,
    )
  }

  internal fun isBootstrapLaunchUri(uri: Uri): Boolean = summarizeLaunchUri(uri).isBootstrap

  private fun resolveHashRoutePath(routeUrl: String?): String {
    val fragmentRoute = when {
      routeUrl.isNullOrBlank() -> DEFAULT_HASH_ROUTE
      routeUrl.startsWith("./#/") -> routeUrl.removePrefix("./#")
      routeUrl.startsWith("/#/") -> routeUrl.removePrefix("/#")
      routeUrl.startsWith("#/") -> routeUrl.removePrefix("#")
      else -> Uri.parse(routeUrl).fragment ?: DEFAULT_HASH_ROUTE
    }

    val path = fragmentRoute.substringBefore('?')
    return if (path.startsWith("/projects")) path else DEFAULT_HASH_ROUTE
  }

  fun callbackBaseUri(): Uri {
    return Uri.Builder()
      .scheme(CALLBACK_SCHEME)
      .authority(CALLBACK_HOST)
      .build()
  }

  /** Fixed phase label for telemetry; never returns raw URI or query values. */
  internal fun callbackTelemetryPhase(uri: Uri?): String {
    if (uri == null || uri.scheme != CALLBACK_SCHEME || uri.host != CALLBACK_HOST) {
      return CALLBACK_TELEMETRY_PHASE_UNKNOWN
    }
    val params = if (!uri.encodedFragment.isNullOrBlank()) {
      Uri.parse("https://bootstrap.invalid/?${uri.encodedFragment}")
    } else {
      uri
    }
    return when (params.getQueryParameter(PARAM_BOOTSTRAP_PHASE)) {
      PHASE_OWNER_CONTEXT -> PHASE_OWNER_CONTEXT
      PHASE_REGISTER -> PHASE_REGISTER
      null -> CALLBACK_TELEMETRY_PHASE_LEGACY
      else -> CALLBACK_TELEMETRY_PHASE_UNKNOWN
    }
  }

  fun parseBootstrapPayload(uri: Uri?): WidgetBootstrapPayload? {
    if (uri == null) return null
    if (uri.scheme != CALLBACK_SCHEME || uri.host != CALLBACK_HOST) return null

    val params = if (!uri.encodedFragment.isNullOrBlank()) {
      Uri.parse("https://bootstrap.invalid/?${uri.encodedFragment}")
    } else {
      uri
    }

    val widgetToken = params.getQueryParameter(PARAM_WIDGET_TOKEN)?.takeIf { it.isNotBlank() } ?: return null
    val installationId = params.getQueryParameter(PARAM_INSTALLATION_ID)?.takeIf { it.isNotBlank() } ?: return null
    val deviceId = params.getQueryParameter(PARAM_DEVICE_ID)?.takeIf { it.isNotBlank() } ?: return null
    val supabaseUrl = params.getQueryParameter(PARAM_SUPABASE_URL)?.takeIf { it.isNotBlank() }
    val bindingGeneration = params.getQueryParameter(PARAM_BINDING_GENERATION)?.toIntOrNull() ?: return null
    val expiresAt = params.getQueryParameter(PARAM_EXPIRES_AT)?.takeIf { it.isNotBlank() } ?: return null
    val bootstrapNonce = params.getQueryParameter(PARAM_BOOTSTRAP_NONCE)?.takeIf { it.isNotBlank() } ?: return null
    val hostInstanceId = params.getQueryParameter(PARAM_HOST_INSTANCE_ID)?.takeIf { it.isNotBlank() } ?: return null
    val phase = params.getQueryParameter(PARAM_BOOTSTRAP_PHASE)
    if (phase != null && phase != PHASE_REGISTER) return null
    val ownerUserId = params.getQueryParameter(PARAM_OWNER_USER_ID)
    if (phase == PHASE_REGISTER && ownerUserId?.let(canonicalUuid::matches) != true) return null
    val widgetActivationId = params.getQueryParameter(PARAM_WIDGET_ACTIVATION_ID)
    if (widgetActivationId != null && (
        phase != PHASE_REGISTER || !canonicalUuid.matches(widgetActivationId) ||
          widgetActivationId != bootstrapNonce
        )
    ) return null

    return WidgetBootstrapPayload(
      widgetToken = widgetToken,
      installationId = installationId,
      deviceId = deviceId,
      supabaseUrl = supabaseUrl,
      bindingGeneration = bindingGeneration,
      expiresAt = expiresAt,
      bootstrapNonce = bootstrapNonce,
      instanceId = params.getQueryParameter(PARAM_INSTANCE_ID)?.takeIf { it.isNotBlank() },
      hostInstanceId = hostInstanceId,
      bootstrapPhase = phase,
      ownerUserId = ownerUserId,
      widgetActivationId = widgetActivationId,
    )
  }

  internal fun parseOwnerContextPayload(uri: Uri?): WidgetOwnerContextPayload? {
    if (uri == null) return null
    if (uri.scheme != CALLBACK_SCHEME || uri.host != CALLBACK_HOST) return null
    val params = if (!uri.encodedFragment.isNullOrBlank()) {
      Uri.parse("https://bootstrap.invalid/?${uri.encodedFragment}")
    } else {
      uri
    }
    if (params.getQueryParameter(PARAM_BOOTSTRAP_PHASE) != PHASE_OWNER_CONTEXT) return null
    if (params.getQueryParameter(PARAM_WIDGET_TOKEN) != null) return null
    val installation = params.getQueryParameter(PARAM_INSTALLATION_ID)?.takeIf(canonicalUuid::matches) ?: return null
    val device = params.getQueryParameter(PARAM_DEVICE_ID)?.takeIf(canonicalUuid::matches) ?: return null
    val nonce = params.getQueryParameter(PARAM_BOOTSTRAP_NONCE)?.takeIf(canonicalUuid::matches) ?: return null
    val owner = params.getQueryParameter(PARAM_OWNER_USER_ID)?.takeIf(canonicalUuid::matches) ?: return null
    val host = params.getQueryParameter(PARAM_HOST_INSTANCE_ID) ?: return null
    if (host.toIntOrNull()?.let { it > 0 && it.toString() == host } != true) return null
    val instance = params.getQueryParameter(PARAM_INSTANCE_ID)
    if (instance != null && !canonicalUuid.matches(instance)) return null
    return WidgetOwnerContextPayload(installation, device, host, nonce, owner, instance)
  }
}
