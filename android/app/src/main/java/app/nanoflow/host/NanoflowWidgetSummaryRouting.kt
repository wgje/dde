package app.nanoflow.host

import java.io.IOException
import java.time.Instant
import java.util.UUID
import androidx.datastore.preferences.core.MutablePreferences
import androidx.datastore.preferences.core.Preferences
import androidx.datastore.preferences.core.stringPreferencesKey
import kotlinx.coroutines.flow.first
import kotlinx.serialization.Serializable
import kotlinx.serialization.decodeFromString
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

internal data class NanoflowWidgetAuthoritativeRefreshStart(
  val ticket: NanoflowWidgetAuthoritativeRefreshTicket,
  val binding: StoredWidgetBinding?,
  val summary: WidgetSummaryResponse?,
  val focusHint: NanoflowStoredFocusHint? = null,
  val focusSelection: WidgetFocusSelection? = null,
  val instanceId: String? = null,
)

internal const val FOCUS_HINT_GRACE_MS = 30_000L

internal fun requestedWidgetFocusSession(
  summary: WidgetSummaryResponse?,
  stored: NanoflowStoredFocusHint?,
  nowMs: Long,
): String? {
  if (stored == null || stored.ambiguous) return null
  val hinted = stored.hint.sessionId.takeIf(::isCanonicalWidgetFocusSession) ?: return null
  val current = summary?.focus?.takeIf { it.active }?.focusSessionId?.takeIf(::isCanonicalWidgetFocusSession)
  val fresh = stored.projectable && nowMs - stored.issuedAtMs in 0..FOCUS_HINT_GRACE_MS
  if (stored.hint.active) return hinted.takeIf { fresh || current == it }
  return current.takeIf { fresh }
}

internal fun isCanonicalWidgetFocusSession(value: String): Boolean =
  runCatching { UUID.fromString(value).toString() == value }.getOrDefault(false)

internal data class WidgetFocusPickerScope(
  val appWidgetId: Int,
  val binding: StoredWidgetBinding,
  val bindingEpoch: Long,
  val instanceId: String,
  val ownerIdentity: String?,
)

internal data class WidgetScopedFocusSessionPage(
  val scope: WidgetFocusPickerScope,
  val sessions: List<WidgetFocusSessionOption>,
  val nextAfter: String?,
)

@Serializable
internal data class WidgetFocusSelection(val bindingEpoch: Long, val instanceId: String, val sessionId: String? = null)

internal fun widgetFocusSelectionKey(id: Int) = stringPreferencesKey("instance.$id.focusSessionSelection")
internal fun legacyWidgetFocusSelectionKey(id: Int) = stringPreferencesKey("instance.$id.selectedFocusSession")

internal fun MutablePreferences.clearWidgetFocusSelection(appWidgetId: Int) {
  remove(widgetFocusSelectionKey(appWidgetId))
  remove(legacyWidgetFocusSelectionKey(appWidgetId))
}

internal fun readWidgetFocusSelection(
  prefs: Preferences,
  appWidgetId: Int,
  bindingEpoch: Long,
): WidgetFocusSelection? {
  val instanceId = prefs[instanceIdKey(appWidgetId)] ?: return null
  val raw = prefs[widgetFocusSelectionKey(appWidgetId)]
  if (raw != null) {
    return runCatching { Json.decodeFromString<WidgetFocusSelection>(raw) }.getOrNull()
      ?.takeIf { it.bindingEpoch == bindingEpoch && it.instanceId == instanceId &&
        (it.sessionId == null || isCanonicalWidgetFocusSession(it.sessionId)) }
  }

  // Older hosts persisted the same scoped selection as a colon-delimited string.
  val legacy = prefs[legacyWidgetFocusSelectionKey(appWidgetId)] ?: return null
  val prefix = "$bindingEpoch:$instanceId:"
  if (!legacy.startsWith(prefix)) return null
  val sessionId = legacy.removePrefix(prefix).takeIf(::isCanonicalWidgetFocusSession) ?: return null
  return WidgetFocusSelection(bindingEpoch, instanceId, sessionId)
}

/** Carry only an existing selection proved to belong to this exact owner and host instance. */
internal fun MutablePreferences.carrySameOwnerFocusSelections(
  previous: NanoflowWidgetBindingMirror?,
  secureBinding: StoredWidgetBinding?,
  pending: NanoflowWidgetBindingMirror,
  registeringOwner: NanoflowWidgetOwnerIdentityState?,
) {
  val target = pending.target ?: return
  val owner = registeringOwner?.activeOwnerUserId ?: return
  if (previous?.phase != NanoflowWidgetBindingMirrorPhase.ACTIVE || previous.target != target ||
    secureBinding?.deviceId != target.deviceId || secureBinding.bindingGeneration != target.bindingGeneration
  ) return

  val ownerKeys = asMap().keys.mapNotNull { key ->
    key.name.takeIf { it.startsWith("instance.") && it.endsWith(".ownerIdentity") }
      ?.removePrefix("instance.")?.removeSuffix(".ownerIdentity")?.toIntOrNull()
  }
  for (id in ownerKeys) {
    if (this[ownerRecoveryStatusKey(id)] != null) continue
    val selection = readWidgetFocusSelection(this, id, previous.epoch) ?: continue
    val instanceOwner = this[ownerIdentityKey(id)]?.let {
      NanoflowWidgetOwnerIdentity.decode(it, registeringOwner.scope.copy(hostInstanceId = id.toString()))
    } ?: continue
    if (instanceOwner.activeOwnerUserId != owner || instanceOwner.activeInstanceId != selection.instanceId) continue

    this[widgetFocusSelectionKey(id)] = Json.encodeToString(selection.copy(bindingEpoch = pending.epoch))
    remove(legacyWidgetFocusSelectionKey(id))
  }
}

internal fun awaitingRegistrationInstanceKey(id: Int) = stringPreferencesKey("instance.$id.awaitingRegistration")

internal fun MutablePreferences.ensureWidgetInstance(id: Int) {
  val key = instanceIdKey(id)
  if (!this[key].isNullOrBlank()) return
  val instanceId = UUID.randomUUID().toString()
  this[key] = instanceId
  this[awaitingRegistrationInstanceKey(id)] = instanceId
}

internal fun pendingWidgetRegistrationSummary(prefs: Preferences, widgetId: Int): WidgetSummaryResponse? {
  val pendingId = prefs[awaitingRegistrationInstanceKey(widgetId)] ?: return null
  if (prefs[instanceIdKey(widgetId)] != pendingId) return null
  return WidgetSummaryResponse(
    trustState = "auth-required",
    code = "INSTANCE_NOT_ACTIVE",
    degradedReasons = listOf("instance-registration-pending"),
  )
}

internal fun WidgetSummaryResponse.requiresWidgetRegistration(): Boolean =
  trustState == "auth-required" && (code == "INSTANCE_NOT_ACTIVE" || code == "INSTANCE_BINDING_MISMATCH")

internal fun WidgetSummaryResponse.forWidgetFocusSelection(selection: WidgetFocusSelection?): WidgetSummaryResponse =
  if (selection == null || (selection.sessionId != null && focus.focusSessionId == selection.sessionId)) this else copy(
    focus = WidgetFocusSummary(),
    commandCenter = WidgetCommandCenterSummary(),
    dock = WidgetDockSummary(),
    entryUrl = "",
    freshnessState = "stale",
  )

internal fun NanoflowWidgetAuthoritativeRefreshStart.requestedFocusSession(nowMs: Long): String? =
  if (focusSelection != null) focusSelection.sessionId else requestedWidgetFocusSession(summary, focusHint, nowMs)

@Serializable
internal data class WidgetFocusSessionOption(val id: String, val startedAt: String, val updatedAt: String)

@Serializable
internal data class WidgetFocusSessionPage(val sessions: List<WidgetFocusSessionOption>, val nextAfter: String?)

@Serializable
private data class WidgetFocusSessionListResponse(val focusSessionList: WidgetFocusSessionPage)

internal fun buildFocusSessionPageRequest(instanceId: String, appWidgetId: Int, after: String?): String? {
  if (after != null && !isCanonicalWidgetFocusSession(after)) return null
  return buildJsonObject {
    put("clientSchemaVersion", 1)
    put("platform", BuildConfig.NANOFLOW_WIDGET_PLATFORM)
    put("supportsPush", BuildConfig.NANOFLOW_FCM_ENABLED)
    put("clientVersion", BuildConfig.NANOFLOW_WIDGET_CLIENT_VERSION)
    put("instanceId", instanceId)
    put("hostInstanceId", appWidgetId.toString())
    put("focusSessionListAfter", after?.let(::JsonPrimitive) ?: JsonNull)
  }.toString()
}

internal fun decodeFocusSessionPage(json: Json, body: String, after: String?): WidgetFocusSessionPage? = runCatching {
  val page = json.decodeFromString<WidgetFocusSessionListResponse>(body).focusSessionList
  require(page.sessions.size <= 20)
  var previousId = after.orEmpty()
  for (session in page.sessions) {
    require(isCanonicalWidgetFocusSession(session.id) && session.id > previousId)
    Instant.parse(session.startedAt)
    Instant.parse(session.updatedAt)
    previousId = session.id
  }
  require(page.nextAfter == null || (page.sessions.size == 20 && page.nextAfter == previousId))
  page
}.getOrNull()

internal fun WidgetSummaryResponse.reportsRequestedFocusSessionUnavailable(): Boolean =
  sourceState == "cloud-confirmed" && code == null && error == null &&
    !focus.active && focus.focusSessionId == null &&
    "ambiguous-active-session" !in degradedReasons && "summary-version-regressed" !in degradedReasons &&
    "focus-lifecycle-mismatch" !in degradedReasons &&
    ("selected-focus-session-unavailable" in degradedReasons || "no-focus-session" in warnings)

internal fun WidgetSummaryResponse.matchesWidgetFocusRequest(sessionId: String): Boolean =
  "ambiguous-active-session" !in degradedReasons && "summary-version-regressed" !in degradedReasons &&
    (focus.focusSessionId == sessionId || reportsRequestedFocusSessionUnavailable())

internal fun WidgetSummaryResponse.reportsExplicitFocusSelectionUnavailable(): Boolean =
  reportsRequestedFocusSessionUnavailable() && "selected-focus-session-unavailable" in degradedReasons

internal fun buildSummaryRequestBody(
  json: Json,
  cachedSummary: WidgetSummaryResponse?,
  instanceId: String,
  hostInstanceId: String,
  focusSessionId: String?,
  pushToken: String? = null,
): String {
  val clientVersion = BuildConfig.NANOFLOW_WIDGET_CLIENT_VERSION.takeIf { it.isNotBlank() }
  val lastKnownVersion = cachedSummary?.takeIf {
    focusSessionId == null || focusSessionId == it.focus.focusSessionId
  }?.summaryVersion
  return json.encodeToString(
    WidgetSummaryRequestPayload(
      clientSchemaVersion = 1,
      platform = BuildConfig.NANOFLOW_WIDGET_PLATFORM,
      supportsPush = BuildConfig.NANOFLOW_FCM_ENABLED,
      clientVersion = clientVersion,
      lastKnownSummaryVersion = lastKnownVersion?.takeIf { it.isNotBlank() },
      focusSessionId = focusSessionId,
      instanceId = instanceId,
      hostInstanceId = hostInstanceId,
      pushToken = pushToken?.trim()?.takeIf { it.isNotBlank() },
    ),
  )
}

internal val transientContextPreservingCodes = setOf(
  "RATE_LIMITED",
  "WIDGET_REFRESH_DISABLED",
)

internal fun preserveCachedContextForTransientSummary(
  summary: WidgetSummaryResponse,
  cachedSummary: WidgetSummaryResponse?,
): WidgetSummaryResponse {
  if (
    cachedSummary == null ||
    summary.code !in transientContextPreservingCodes ||
    (summary.focus.focusSessionId != null && summary.focus.focusSessionId != cachedSummary.focus.focusSessionId)
  ) {
    return summary
  }

  return summary.copy(
    summaryVersion = cachedSummary.summaryVersion,
    cloudUpdatedAt = cachedSummary.cloudUpdatedAt,
    consistencyState = cachedSummary.consistencyState ?: summary.consistencyState,
    entryUrl = cachedSummary.entryUrl.ifBlank { summary.entryUrl },
    focus = cachedSummary.focus,
    dock = cachedSummary.dock,
    commandCenter = cachedSummary.commandCenter,
    blackBox = cachedSummary.blackBox,
  )
}

internal fun WidgetSummaryResponse.hasUsableCloudEnvelope(): Boolean =
  schemaVersion == 1 && sourceState == "cloud-confirmed" && !summaryVersion.isNullOrBlank() &&
    code == null && error == null && trustState in acceptedCloudSummaryTrustStates

internal fun decodeWidgetSummaryResponse(json: Json, statusCode: Int, body: String): WidgetSummaryResponse {
  val summary = json.decodeFromString(WidgetSummaryResponse.serializer(), body)
  require(statusCode !in 200..299 || summary.hasUsableCloudEnvelope()) {
    "widget-summary success payload does not describe a usable cloud summary"
  }
  return summary
}

private val acceptedCloudSummaryTrustStates = setOf("verified", "trusted", "provisional")

internal fun buildRetryableSummaryFallback(
  statusCode: Int,
  parseFailed: Boolean,
  summary: WidgetSummaryResponse,
  cachedSummary: WidgetSummaryResponse?,
): WidgetSummaryResponse {
  val rateLimited = statusCode == 429
  val code = when {
    rateLimited -> "RATE_LIMITED"
    parseFailed -> "WIDGET_SUMMARY_INVALID"
    else -> "WIDGET_TEMPORARILY_UNAVAILABLE"
  }
  return buildTransportFallback(
    cachedSummary,
    IllegalStateException("widget-summary HTTP ${statusCode}"),
    reason = if (parseFailed) "summary-parse-failed" else "summary-temporarily-unavailable",
    code = code,
  ).copy(retryAfterSeconds = if (rateLimited) summary.retryAfterSeconds?.takeIf { it > 0 } ?: 30 else null)
}
internal fun buildTransportFallback(
  cachedSummary: WidgetSummaryResponse?,
  error: Throwable,
  reason: String = "transport-failed",
  code: String? = null,
): WidgetSummaryResponse {
  return cachedSummary?.copy(
    trustState = when (cachedSummary.trustState) {
      "auth-required" -> "auth-required"
      "untrusted" -> "untrusted"
      else -> "provisional"
    },
    sourceState = "cache-only",
    warnings = (cachedSummary.warnings + listOf(reason)).distinct(),
    degradedReasons = (cachedSummary.degradedReasons + listOf(reason)).distinct(),
    error = error.message ?: "widget-summary 请求失败",
    code = code ?: cachedSummary.code,
  ) ?: WidgetSummaryResponse(
    trustState = "untrusted",
    sourceState = "cache-only",
    error = error.message ?: "widget-summary 请求失败",
    code = code ?: "WIDGET_SUMMARY_TRANSPORT_FAILED",
    degradedReasons = listOf(reason),
    warnings = listOf(reason),
  )
}

/** Keep automatic and uncertain selections in the Focus refresh scope. */
internal suspend fun NanoflowWidgetStore.focusActionRefreshOrder(
  installed: IntArray,
  originWidgetId: Int,
  focusSessionId: String,
  requiredWaitDeadlineMs: Long? = null,
): IntArray {
  val snapshot = try {
    context.widgetDataStore.data.first()
  } catch (error: IOException) {
    if (requiredWaitDeadlineMs != null) throw error
    return installed
  }
  val mirror = readBindingMirror(snapshot)
  if (mirror?.phase != NanoflowWidgetBindingMirrorPhase.ACTIVE || mirror.target == null) {
    return if (requiredWaitDeadlineMs == null) installed else intArrayOf()
  }

  val order = ArrayList<Int>(installed.size)
  for (id in installed) {
    if (id == originWidgetId && requiredWaitDeadlineMs == null) {
      order.add(0, id)
      continue
    }
    if (snapshot[ownerRecoveryStatusKey(id)] != null) {
      if (requiredWaitDeadlineMs == null) order.add(id)
      continue
    }
    val selectedSession = readWidgetFocusSelection(snapshot, id, mirror.epoch)?.sessionId
    if (selectedSession != null && selectedSession != focusSessionId) continue
    val summary = pendingWidgetRegistrationSummary(snapshot, id)
      ?: authoritativeState.readAuthoritativeSummary(snapshot, id, mirror.target, mirror.epoch)
    if (summary?.requiresWidgetRegistration() == true) continue
    if (requiredWaitDeadlineMs != null && (summary?.focus?.focusSessionId != focusSessionId ||
        !NanoflowWidgetFocusWaitRefresh.hasDeadline(summary, requiredWaitDeadlineMs))
    ) continue
    if (id == originWidgetId) order.add(0, id) else order.add(id)
  }
  return order.toIntArray()
}
