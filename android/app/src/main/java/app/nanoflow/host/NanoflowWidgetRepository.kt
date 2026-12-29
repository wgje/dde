package app.nanoflow.host

import android.appwidget.AppWidgetManager
import android.content.ComponentName
import android.content.Context
import android.net.Uri
import androidx.datastore.preferences.core.MutablePreferences
import androidx.datastore.preferences.core.booleanPreferencesKey
import androidx.datastore.preferences.core.intPreferencesKey
import androidx.datastore.preferences.core.longPreferencesKey
import androidx.datastore.preferences.core.stringPreferencesKey
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.flow
import kotlinx.coroutines.withContext
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import java.io.BufferedReader
import java.io.InputStreamReader
import java.net.HttpURLConnection
import java.net.URL
import java.time.Duration
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter

internal fun selectedTaskIndexKey(id: Int) = intPreferencesKey("instance.$id.selectedTaskIndex")
internal fun focusWaitMenuOpenKey(id: Int) = booleanPreferencesKey("instance.$id.focusWaitMenuOpen")
internal data class WidgetFocusOptimisticSnapshot(
  val source: NanoflowWidgetOptimisticSummarySnapshot,
  val selectedTaskIndex: Int,
  val focusWaitMenuOpen: Boolean = false,
)

internal sealed interface WidgetOptimisticResult<out Snapshot> {
  data class Committed<Snapshot>(val snapshot: Snapshot) : WidgetOptimisticResult<Snapshot>
  data object CurrentNoSnapshot : WidgetOptimisticResult<Nothing>
  data object RejectedStale : WidgetOptimisticResult<Nothing>
}
internal typealias WidgetOptimisticSummaryResult = WidgetOptimisticResult<NanoflowWidgetOptimisticSummarySnapshot>
private suspend inline fun <Source, Snapshot> WidgetOptimisticResult<Source>.mapCommitted(
  transform: suspend (Source) -> WidgetOptimisticResult<Snapshot>,
): WidgetOptimisticResult<Snapshot> = when (this) {
  is WidgetOptimisticResult.Committed -> transform(snapshot)
  WidgetOptimisticResult.CurrentNoSnapshot -> WidgetOptimisticResult.CurrentNoSnapshot
  WidgetOptimisticResult.RejectedStale -> WidgetOptimisticResult.RejectedStale
}
private fun <Snapshot> NanoflowWidgetOptimisticSummarySnapshot.currentNoSnapshot(
  onCurrent: () -> Unit = {},
): WidgetOptimisticResult<Snapshot> = if (ticket.commitIfCurrent(onCurrent))
  WidgetOptimisticResult.CurrentNoSnapshot else WidgetOptimisticResult.RejectedStale
private fun <Snapshot> WidgetOptimisticResult<Snapshot>.publishIfCommitted(
  ticket: NanoflowWidgetAuthoritativeRefreshTicket,
  publish: () -> Unit,
): WidgetOptimisticResult<Snapshot> = also { result ->
  if (result is WidgetOptimisticResult.Committed) ticket.commitIfCurrent(publish)
}

internal fun clearLocalWidgetState(prefs: MutablePreferences, id: Int) {
  prefs.remove(sizeBucketKey(id))
  prefs.remove(gatePageIndexKey(id))
  prefs.remove(gateSelectedEntryIdKey(id))
  prefs.remove(selectedTaskIndexKey(id))
  prefs.remove(focusWaitMenuOpenKey(id))
  prefs.remove(lastAppliedLayoutSignatureKey(id))
}

data class PendingFocusActiveHint(
  val active: Boolean,
  val sessionId: String,
  val revisionMicros: Long,
  val eventId: String,
  val deviceId: String,
  val bindingGeneration: Int,
  val issuedAtMs: Long,
)

data class PendingFocusMutation(
  val action: String,
  val issuedAtMs: Long,
)

internal data class NanoflowWidgetAuthoritativeRefreshTicket(
  val processEpoch: String,
  val bindingEpoch: Long,
  val owner: NanoflowWidgetBindingIdentity?,
  val appWidgetId: Int,
  val attempt: Long,
  internal val bindingSerial: Long,
  private val registry: NanoflowWidgetAuthoritativeRefreshAttemptRegistryCore,
) {
  var completionQuality = NanoflowWidgetTargetSettlementQuality.DEGRADED // fallback/cache only
  var retryRequired = false
  var pendingBootstrapMarker: String? = null
  fun isCurrent(): Boolean = registry.isCurrent(this)
  fun commitIfCurrent(block: () -> Unit): Boolean = registry.commitIfCurrent(this, block)
}

internal class NanoflowWidgetAuthoritativeRenderPreparation {
  var sizeBucket: String? = null
  var clearFocusHint: PendingFocusActiveHint? = null
  var gatePageIndex: Int = 0
  var gateSelectedEntryId: String? = null
  var gateSelectionChanged: Boolean = false

  fun selectGate(pageIndex: Int, entryId: String?) {
    gatePageIndex = pageIndex.coerceAtLeast(0)
    gateSelectedEntryId = entryId
    gateSelectionChanged = true
  }
}

internal enum class WidgetSummaryBackoff { RATE_LIMITED, REFRESH_DISABLED }

internal data class NanoflowWidgetAuthoritativeRefreshCommit(
  val summary: WidgetSummaryResponse,
  val clearWidgetContext: Boolean = false,
  val clearBinding: Boolean = false,
  val backoffSeconds: Int? = null,
  val backoffKind: WidgetSummaryBackoff = WidgetSummaryBackoff.RATE_LIMITED,
  val clearBackoff: Boolean = false,
  val clearRegisteredPushToken: Boolean = false,
  val clearFocusHint: PendingFocusActiveHint? = null,
  val clearFocusMutation: PendingFocusMutation? = null,
  val clearFocusSelection: WidgetFocusSelection? = null,
)

internal fun clearExpectedAuthoritativeFocusState(
  prefs: MutablePreferences,
  id: Int,
  commit: NanoflowWidgetAuthoritativeRefreshCommit,
) {
  commit.clearFocusHint?.let { expected ->
    val current = NanoflowWidgetFocusHintPreferences.read(prefs, id)
    val hint = current?.hint
    if (current?.issuedAtMs == expected.issuedAtMs && hint?.eventId == expected.eventId &&
      hint.revisionMicros == expected.revisionMicros && hint.deviceId == expected.deviceId &&
      hint.bindingGeneration == expected.bindingGeneration
    ) NanoflowWidgetFocusHintPreferences.write(prefs, id, current.copy(projectable = false))
  }
  val actionKey = stringPreferencesKey("instance.$id.pendingFocusMutationAction")
  val issuedKey = longPreferencesKey("instance.$id.pendingFocusMutationIssuedAtMs")
  commit.clearFocusMutation?.let { expected ->
    if (prefs[actionKey] == expected.action && prefs[issuedKey] == expected.issuedAtMs) {
      prefs.remove(actionKey)
      prefs.remove(issuedKey)
    }
  }
}

private const val FOCUS_MUTATION_GRACE_MS = 30_000L
private const val FOCUS_MUTATION_COMPLETE = "complete-front"
private const val FOCUS_MUTATION_WAIT = "wait-front"
private const val GATE_READ_REAPPEAR_COOLDOWN_MS = 30 * 60 * 1000L

private data class NanoflowWidgetFocusProjection(
  val summary: WidgetSummaryResponse,
  val clearHint: PendingFocusActiveHint? = null,
  val publishReconciled: (() -> Unit)? = null,
)

private data class NanoflowWidgetMutationProjection(
  val summary: WidgetSummaryResponse,
  val clearMutation: PendingFocusMutation? = null,
  val publishReconciled: (() -> Unit)? = null,
)

private fun Throwable.rethrowWidgetRefreshCancellation() {
  if (this is CancellationException) throw this
}

internal fun resolveRenderableGateEntriesForBlackBox(
  blackBox: WidgetBlackBoxSummary,
  privacyMode: Boolean,
  now: Instant = Instant.now(),
): List<WidgetGatePreview> {
  val entries = mutableListOf<WidgetGatePreview>()
  val fallbackEntries = mutableListOf<WidgetGatePreview>()

  fun appendIfRenderable(preview: WidgetGatePreview) {
    if (!preview.valid) {
      return
    }

    val hiddenByCooldown = isGateReadCoolingDownForBlackBox(preview, now)
    val hiddenByMissingContent = !privacyMode && preview.content.isNullOrBlank()
    val renderableIndex = entries.indexOfFirst { existing -> areSameGatePreview(existing, preview) }
    if (renderableIndex >= 0) {
      if (!hiddenByCooldown && !hiddenByMissingContent) {
        entries[renderableIndex] = preferRicherGatePreviewForBlackBox(entries[renderableIndex], preview)
      }
      return
    }

    val fallbackIndex = fallbackEntries.indexOfFirst { existing -> areSameGatePreview(existing, preview) }

    if (hiddenByCooldown || hiddenByMissingContent) {
      if (fallbackIndex >= 0) {
        fallbackEntries[fallbackIndex] = preferRicherGatePreviewForBlackBox(fallbackEntries[fallbackIndex], preview)
      } else {
        fallbackEntries.add(preview)
      }
      return
    }

    if (fallbackIndex >= 0) {
      fallbackEntries.removeAt(fallbackIndex)
    }
    entries.add(preview)
  }

  blackBox.previews.forEach(::appendIfRenderable)
  appendIfRenderable(blackBox.gatePreview)

  if (entries.isNotEmpty() || blackBox.pendingCount <= 0) {
    return entries
  }

  val fallbackPreview = fallbackEntries.firstOrNull { !it.entryId.isNullOrBlank() }
    ?: fallbackEntries.firstOrNull()
  return fallbackPreview?.let(::listOf) ?: emptyList()
}

private fun isGateReadCoolingDownForBlackBox(
  preview: WidgetGatePreview,
  now: Instant,
): Boolean {
  if (!preview.isRead) {
    return false
  }

  val updatedAt = runCatching {
    Instant.parse(preview.updatedAt?.takeIf { it.isNotBlank() } ?: preview.createdAt ?: "")
  }.getOrNull()
  if (updatedAt == null) return false
  val elapsedMs = Duration.between(updatedAt, now).toMillis().coerceAtLeast(0)
  return elapsedMs < GATE_READ_REAPPEAR_COOLDOWN_MS
}

internal fun buildOptimisticBlackBoxActionPatch(
  blackBox: WidgetBlackBoxSummary,
  entryId: String,
  action: BlackBoxEntryAction,
  gateEntries: List<WidgetGatePreview>,
  selectedGateIndex: Int,
  previousSelectedEntryId: String?,
  now: Instant = Instant.now(),
): WidgetBlackBoxOptimisticPatch? {
  val targetPreview = blackBox.previews.firstOrNull { it.entryId == entryId }
    ?: blackBox.gatePreview.takeIf { it.entryId == entryId && it.valid }
    ?: return null
  val unreadDelta = if (!targetPreview.isRead) 1 else 0
  val newPendingCount = when (action) {
    BlackBoxEntryAction.READ -> (blackBox.pendingCount - 1).coerceAtLeast(0)
    BlackBoxEntryAction.COMPLETE -> (blackBox.pendingCount - 1).coerceAtLeast(0)
  }
  val newPreviews = when (action) {
    BlackBoxEntryAction.READ -> blackBox.previews.filterNot { it.entryId == entryId }
    BlackBoxEntryAction.COMPLETE -> blackBox.previews.filterNot { it.entryId == entryId }
  }
  val candidateEntries = rotateGateEntriesAfterForBlackBox(gateEntries, selectedGateIndex)
    .filterNot { it.entryId == entryId }
  val nextSelectedEntryId = when (action) {
    BlackBoxEntryAction.READ -> resolveNextGateEntryIdForBlackBox(candidateEntries, now)
    BlackBoxEntryAction.COMPLETE -> candidateEntries.firstOrNull()?.entryId
  }
  val nextPreview = when {
    nextSelectedEntryId.isNullOrBlank() -> null
    else -> newPreviews.firstOrNull { it.entryId == nextSelectedEntryId }
      ?: candidateEntries.firstOrNull { it.entryId == nextSelectedEntryId }
  }
  val newGatePreview = when (action) {
    BlackBoxEntryAction.READ -> when {
      blackBox.gatePreview.entryId == entryId -> nextPreview ?: WidgetGatePreview()
      previousSelectedEntryId == entryId -> nextPreview ?: WidgetGatePreview()
      else -> blackBox.gatePreview
    }
    BlackBoxEntryAction.COMPLETE -> {
      if (blackBox.gatePreview.entryId == entryId || previousSelectedEntryId == entryId) {
        nextPreview ?: WidgetGatePreview()
      } else {
        blackBox.gatePreview
      }
    }
  }
  val newUnreadCount = (resolveBlackBoxUnreadCountForPatch(blackBox) - unreadDelta)
    .coerceAtLeast(0)
    .coerceAtMost(newPendingCount)
  return WidgetBlackBoxOptimisticPatch(
    blackBox = blackBox.copy(
      pendingCount = newPendingCount,
      unreadCount = newUnreadCount,
      previews = newPreviews,
      gatePreview = newGatePreview,
    ),
    nextSelectedEntryId = nextSelectedEntryId,
  )
}

private fun rotateGateEntriesAfterForBlackBox(
  entries: List<WidgetGatePreview>,
  selectedGateIndex: Int,
): List<WidgetGatePreview> {
  if (entries.isEmpty()) return emptyList()
  val safeIndex = selectedGateIndex.coerceIn(0, entries.lastIndex)
  return entries.drop(safeIndex + 1) + entries.take(safeIndex + 1)
}

private fun resolveNextGateEntryIdForBlackBox(
  candidateEntries: List<WidgetGatePreview>,
  now: Instant,
): String? {
  return candidateEntries.firstOrNull { !isGateReadCoolingDownForBlackBox(it, now) }?.entryId
}

private fun resolveBlackBoxUnreadCountForPatch(blackBox: WidgetBlackBoxSummary): Int {
  val pendingCount = blackBox.pendingCount.coerceAtLeast(0)
  val explicitUnreadCount = blackBox.unreadCount
  if (explicitUnreadCount != null) {
    return explicitUnreadCount.coerceIn(0, pendingCount)
  }

  val previewUnreadCount = blackBox.previews.count { !it.isRead }
  return previewUnreadCount.coerceAtMost(pendingCount)
}

private data class VisibleCommandCenterTask(
  val position: Int,
  val taskId: String?,
  val projectId: String?,
  val title: String?,
  val projectTitle: String?,
  val estimatedMinutes: Int?,
  val waitMinutes: Int?,
  val waitEndAt: String?,
  val waitExpired: Boolean,
  val isMain: Boolean,
  val valid: Boolean,
)

internal data class NanoflowWidgetRefreshTelemetryState(
  val bindingState: String,
  val summaryCode: String,
)

private val refreshSummaryCodePattern = Regex("^[A-Z0-9][A-Z0-9_-]{0,63}$")

internal fun resolveWidgetRefreshTelemetryState(
  recoveryRequired: Boolean,
  bindingPresent: Boolean,
  bindingExpired: Boolean,
  summaryCode: String?,
  instanceRequiresRegistration: Boolean = false,
): NanoflowWidgetRefreshTelemetryState {
  val bindingState = when {
    recoveryRequired -> "recovery-required"
    !bindingPresent -> "unbound"
    bindingExpired -> "expired"
    instanceRequiresRegistration -> "registration-required"
    else -> "bound"
  }
  val normalizedSummaryCode = summaryCode?.trim()?.takeIf { refreshSummaryCodePattern.matches(it) }
  val effectiveSummaryCode = when {
    bindingState == "recovery-required" -> "WIDGET_BOOTSTRAP_REQUIRED"
    normalizedSummaryCode != null -> normalizedSummaryCode
    summaryCode == null && (bindingState == "unbound" || bindingState == "expired") -> "WIDGET_BOOTSTRAP_REQUIRED"
    else -> "UNKNOWN"
  }
  return NanoflowWidgetRefreshTelemetryState(bindingState, effectiveSummaryCode)
}

class NanoflowWidgetRepository internal constructor(
  private val context: Context,
  private val store: NanoflowWidgetStore,
  private val focusActionTransport: (suspend (String, String, String) -> HttpResponse)? = null,
  private val summaryTransport: (suspend (String, String, String) -> HttpResponse)? = null,
) {
  constructor(context: Context) : this(context, NanoflowWidgetStore(context))
  private val clockFormatter = DateTimeFormatter.ofPattern("HH:mm")
  private val shortDateFormatter = DateTimeFormatter.ofPattern("MM-dd")
  private val bootstrapTtlMs = 15 * 60 * 1000L
  private val registeredPushTokenRepairIntervalMs = 24 * 60 * 60 * 1000L
  private val pushTokenRepairDegradedReason = "push-token-missing"
  private val bindingResetCodes = setOf(
    "WIDGET_TOKEN_REQUIRED",
    "DEVICE_NOT_FOUND",
    "DEVICE_REVOKED",
    "BINDING_MISMATCH",
    "TOKEN_EXPIRED",
    "TOKEN_INVALID",
  )
  private val bootstrapRequiredCodes = bindingResetCodes + setOf(
    "WIDGET_BOOTSTRAP_REQUIRED",
    "INSTANCE_CONTEXT_REQUIRED",
    "INSTANCE_CONTEXT_INVALID",
    "INSTANCE_NOT_ACTIVE",
    "INSTANCE_BINDING_MISMATCH",
  )
  private val widgetContextResetCodes = setOf(
    "INSTANCE_CONTEXT_INVALID",
    "INSTANCE_NOT_ACTIVE",
    "INSTANCE_BINDING_MISMATCH",
  )
  private val json = Json {
    ignoreUnknownKeys = true
    explicitNulls = false
  }

  suspend fun buildLaunchUri(
    appWidgetId: Int,
    preferredEntrySource: NanoFlowEntrySource,
    launchIntent: NanoFlowLaunchIntent,
    requestedTaskIndex: Int = -1,
    requestedTaskId: String? = null,
    gateEntryId: String? = null,
  ): Uri {
    val bridgeContext = if (shouldBootstrap(appWidgetId)) {
      buildBridgeContext(appWidgetId)
    } else {
      null
    }
    val entrySource = if (bridgeContext != null) NanoFlowEntrySource.TWA else preferredEntrySource
    val summary = store.readSummary(appWidgetId)
    val focusSessionId = if (bridgeContext == null && entrySource == NanoFlowEntrySource.WIDGET &&
      launchIntent == NanoFlowLaunchIntent.OPEN_WORKSPACE
    ) store.readWorkspaceFocusSelection(appWidgetId) else null
    val contextualEntryUrl = if (focusSessionId == null || summary?.focus?.focusSessionId == focusSessionId) {
      resolveSelectedTaskEntryUrl(summary, requestedTaskId, requestedTaskIndex) ?: summary?.entryUrl
    } else null
    val contextualLaunchUri = resolveSummaryLaunchUri(contextualEntryUrl)

    if (bridgeContext == null && launchIntent == NanoFlowLaunchIntent.OPEN_WORKSPACE &&
      contextualLaunchUri != null && focusSessionId == null
    ) return contextualLaunchUri

    if (bridgeContext != null) {
      NanoflowWidgetTelemetry.info(
        "widget_bootstrap_launch_ready",
        mapOf(
          "appWidgetId" to appWidgetId,
          "entrySource" to entrySource.queryValue,
          "launchIntent" to launchIntent.queryValue,
          "instanceId" to NanoflowWidgetTelemetry.redactId(bridgeContext.instanceId),
          "pendingPushToken" to !bridgeContext.pendingPushToken.isNullOrBlank(),
          "sizeBucket" to bridgeContext.sizeBucket,
        ),
      )
    }

    return NanoflowBootstrapContract.buildLaunchUri(
      entrySource = entrySource,
      launchIntent = launchIntent,
      bridgeContext = bridgeContext,
      routeUrl = contextualEntryUrl.takeIf { contextualLaunchUri != null },
      gateEntryId = gateEntryId,
      focusSessionId = focusSessionId,
    )
  }

  suspend fun buildBridgeContext(appWidgetId: Int): WidgetBridgeContext {
    val identity = store.ensureDeviceIdentity()
    val storedInstanceId = store.ensureInstanceId(appWidgetId)
    val bootstrapPushToken = store.readPendingPushToken()
      ?.takeIf { BuildConfig.NANOFLOW_FCM_ENABLED }
    val prepared = when (val attempt = store.ownerBinding.prepare(appWidgetId, identity, bootstrapPushToken)) {
      is NanoflowWidgetOwnerPreparation.Ready -> attempt
      is NanoflowWidgetOwnerPreparation.RecoveryRequired ->
        throw NanoflowWidgetOwnerRecoveryRequiredException(attempt.evidence)
    }
    val pending = checkNotNull(prepared.state.pending) { "Widget owner bootstrap attempt missing" }
    val pendingPushToken = prepared.requestedPushToken
    // Context phase keeps the stored UUID so a legacy web that ignores the phase behaves exactly
    // as before; the register phase carries the owner-selected UUID.
    val instanceId = pending.instanceId ?: storedInstanceId
    val bootstrapNonce = pending.nonce
    val phase = if (pending.stage == NanoflowWidgetOwnerStage.OWNER_CONTEXT_PENDING) {
      NanoflowBootstrapContract.PHASE_OWNER_CONTEXT
    } else {
      NanoflowBootstrapContract.PHASE_REGISTER
    }
    val sizeBucket = store.readSizeBucket(appWidgetId) ?: resolveSizeBucket(appWidgetId)
    NanoflowWidgetTelemetry.info("widget_bootstrap_nonce_issued", mapOf(
      "appWidgetId" to appWidgetId, "instanceId" to NanoflowWidgetTelemetry.redactId(instanceId),
      "installationId" to NanoflowWidgetTelemetry.redactId(identity.installationId),
      "pendingPushToken" to !pendingPushToken.isNullOrBlank(), "sizeBucket" to sizeBucket, "phase" to phase))
    val captured = WidgetBridgeContext(
      installationId = identity.installationId,
      deviceId = identity.deviceId,
      deviceSecret = identity.deviceSecret,
      clientVersion = BuildConfig.NANOFLOW_WIDGET_CLIENT_VERSION,
      instanceId = instanceId,
      hostInstanceId = appWidgetId.toString(),
      bootstrapNonce = bootstrapNonce,
      sizeBucket = sizeBucket,
      pendingPushToken = pendingPushToken,
      bootstrapPhase = phase,
      originOwnerUserId = pending.ownerUserId,
      bootstrapActionExpiresAtMs = pending.expiresAtMs,
    )
    // Never expose the device secret in a URL: exchange it for a short-lived v3 ticket first.
    return NanoflowWidgetBootstrapTickets.runtime.attach(captured) {
      val current = store.readPendingBootstrap(appWidgetId)
      store.ensureDeviceIdentity() == identity && current?.nonce == captured.bootstrapNonce &&
        current.requestedPushToken == captured.pendingPushToken && store.readSizeBucket(appWidgetId) == captured.sizeBucket
    }
  }

  suspend fun resolveDisplayedGateEntries(
    appWidgetId: Int,
    summary: WidgetSummaryResponse,
  ): List<WidgetGatePreview> {
    val privacyMode = store.isPrivacyModeEnabled()
    return resolveDisplayedGateEntries(appWidgetId, summary, privacyMode)
  }

  internal suspend fun consumeBootstrapUri(uri: Uri?): NanoflowWidgetBootstrapConsumption {
    val callbackPhase = NanoflowBootstrapContract.callbackTelemetryPhase(uri)
    consumeOwnerContextBootstrapUri(context, store, uri, callbackPhase)?.let { return it }
    if (callbackPhase == NanoflowBootstrapContract.PHASE_OWNER_CONTEXT) {
      emitBootstrapCallbackReceived(callbackPhase)
    }
    val payload = NanoflowBootstrapContract.parseBootstrapPayload(uri)
    if (payload == null) {
      emitBootstrapCallbackRejected(callbackPhase, "invalid-payload")
      return NanoflowWidgetBootstrapConsumption.rejected()
    }

    val hostWidgetId = payload.hostInstanceId.toIntOrNull()
    if (hostWidgetId == null) {
      emitBootstrapCallbackRejected(callbackPhase, "invalid-host-instance-id")
      return NanoflowWidgetBootstrapConsumption.rejected()
    }

    emitBootstrapCallbackReceived(
      callbackPhase,
      hostWidgetId,
      mapOf(
        "bindingGeneration" to payload.bindingGeneration,
        "instanceId" to NanoflowWidgetTelemetry.redactId(payload.instanceId),
        "installationId" to NanoflowWidgetTelemetry.redactId(payload.installationId),
      ),
    )

    if (!NanoflowWidgetReceiver.hasInstalledWidgets(context, hostWidgetId)) {
      store.clearPendingBootstrap(hostWidgetId)
      emitBootstrapCallbackRejected(callbackPhase, "widget-not-installed", hostWidgetId)
      return NanoflowWidgetBootstrapConsumption.rejected()
    }

    val pendingBootstrap = store.readPendingBootstrap(hostWidgetId)
    if (pendingBootstrap == null) {
      emitBootstrapCallbackRejected(callbackPhase, "pending-bootstrap-missing", hostWidgetId)
      return NanoflowWidgetBootstrapConsumption.rejected()
    }

    if (System.currentTimeMillis() - pendingBootstrap.issuedAtMs > bootstrapTtlMs) {
      store.clearPendingBootstrapIfMatches(hostWidgetId, pendingBootstrap.nonce)
      emitBootstrapCallbackRejected(callbackPhase, "pending-bootstrap-expired", hostWidgetId)
      return NanoflowWidgetBootstrapConsumption.rejected()
    }

    val identity = store.ensureDeviceIdentity()
    if (payload.installationId != identity.installationId) {
      emitBootstrapCallbackRejected(callbackPhase, "installation-mismatch", hostWidgetId)
      return NanoflowWidgetBootstrapConsumption.rejected()
    }
    if (payload.deviceId != identity.deviceId) {
      emitBootstrapCallbackRejected(callbackPhase, "device-mismatch", hostWidgetId)
      return NanoflowWidgetBootstrapConsumption.rejected()
    }
    if (payload.bootstrapNonce != pendingBootstrap.nonce) {
      emitBootstrapCallbackRejected(callbackPhase, "nonce-mismatch", hostWidgetId)
      return NanoflowWidgetBootstrapConsumption.rejected()
    }

    val localInstanceId = store.readInstanceId(hostWidgetId)
    if (localInstanceId == null) {
      emitBootstrapCallbackRejected(callbackPhase, "instance-missing", hostWidgetId)
      return NanoflowWidgetBootstrapConsumption.rejected()
    }
    if (payload.instanceId != localInstanceId) {
      emitBootstrapCallbackRejected(
        callbackPhase,
        "instance-mismatch",
        hostWidgetId,
        mapOf("instanceId" to NanoflowWidgetTelemetry.redactId(localInstanceId)),
      )
      return NanoflowWidgetBootstrapConsumption.rejected()
    }

    val renderTicket = store.finalizeBootstrapPayload(payload, pendingBootstrap.requestedPushToken)
    emitBootstrapCallbackAccepted(
      callbackPhase,
      hostWidgetId,
      mapOf(
        "bindingGeneration" to payload.bindingGeneration,
        "expiresAt" to payload.expiresAt,
        "instanceId" to NanoflowWidgetTelemetry.redactId(localInstanceId),
      ),
    )
    return NanoflowWidgetBootstrapConsumption.accepted(hostWidgetId, payload.bindingGeneration, renderTicket)
  }

  suspend fun rememberPushToken(pushToken: String): Boolean {
    val normalizedPushToken = pushToken.trim()
    if (normalizedPushToken.isBlank()) return false
    if (store.readPendingPushToken()?.trim() == normalizedPushToken) {
      return false
    }
    val registeredPushToken = store.readRegisteredPushToken()?.trim()
    val registeredPushTokenAckAtMs = store.readRegisteredPushTokenAckAtMs()
    val isRecentlyAcknowledged = registeredPushToken == normalizedPushToken
      && registeredPushTokenAckAtMs != null
      && System.currentTimeMillis() - registeredPushTokenAckAtMs < registeredPushTokenRepairIntervalMs
    if (isRecentlyAcknowledged) {
      return false
    }

    store.persistPendingPushToken(normalizedPushToken)
    return true
  }

  private suspend fun reportMissingPushTokenState(
    appWidgetId: Int,
    summary: WidgetSummaryResponse,
    ticket: NanoflowWidgetAuthoritativeRefreshTicket,
  ) {
    if (!summary.degradedReasons.contains(pushTokenRepairDegradedReason)) {
      return
    }

    if (!BuildConfig.NANOFLOW_FCM_ENABLED) {
      publishAuthoritativeRefreshIfCurrent(ticket) {
        NanoflowWidgetTelemetry.warn(
          "widget_push_token_repair_skipped",
          mapOf("appWidgetId" to appWidgetId, "reason" to "fcm-disabled"),
        )
      }
      return
    }

    if (!store.readPendingPushToken().isNullOrBlank()) {
      publishAuthoritativeRefreshIfCurrent(ticket) {
        NanoflowWidgetTelemetry.info("widget_push_token_repair_already_pending", mapOf("appWidgetId" to appWidgetId))
      }
      return
    }

    publishAuthoritativeRefreshIfCurrent(ticket) {
      NanoflowWidgetTelemetry.warn(
        "widget_push_token_repair_skipped",
        mapOf("appWidgetId" to appWidgetId, "reason" to "token-fetch-deferred"),
      )
    }
  }

  private fun publishAuthoritativeRefreshIfCurrent(
    ticket: NanoflowWidgetAuthoritativeRefreshTicket,
    publish: () -> Unit,
  ): Boolean = ticket.commitIfCurrent { runCatching(publish) }

  internal fun refreshInstalledWidgets(excludedAppWidgetId: Int? = null) = flow {
    val appWidgetManager = AppWidgetManager.getInstance(context)
    val componentName = ComponentName(context, NanoflowWidgetReceiver::class.java)
    for (appWidgetId in appWidgetManager.getAppWidgetIds(componentName)) {
      if (appWidgetId == excludedAppWidgetId) continue
      refreshWidget(appWidgetId)?.let { emit(it) }
    }
  }

  internal suspend fun beginOwnerRecoveryRebind(appWidgetId: Int): NanoflowWidgetOwnerIdentityState =
    store.beginOwnerRecoveryRebind(appWidgetId)
  internal suspend fun wakeGateReplay(appWidgetId: Int? = null) =
    NanoflowWidgetGateReplayWorker.reschedulePending(context, store, appWidgetId)

  internal suspend fun refreshWidget(
    appWidgetId: Int,
    dueWait: NanoflowWidgetFocusWaitRefresh.Deadline? = null,
  ): NanoflowWidgetAuthoritativeRefreshTicket? {
    var committed: NanoflowWidgetAuthoritativeRefreshTicket? = null
    refreshSummary(appWidgetId, dueWait = dueWait) { committed = it }
    return committed // A superseded request has no publication ticket.
  }

  internal suspend fun readRefreshTelemetryState(appWidgetId: Int): NanoflowWidgetRefreshTelemetryState {
    val recoveryRequired = store.ownerRecoveryRequired(appWidgetId)
    val binding = store.readBinding()
    val summary = store.readSummary(appWidgetId)
    return resolveWidgetRefreshTelemetryState(
      recoveryRequired = recoveryRequired,
      bindingPresent = binding != null,
      bindingExpired = binding != null && isBindingExpired(binding),
      summaryCode = summary?.code,
      instanceRequiresRegistration = summary?.requiresWidgetRegistration() == true,
    )
  }

  /**
   * 大门已读与完成通过 widget-black-box-action 写入 black_box_entries
   * 对应行的 is_read / is_completed 置为 true，而不启动 TWA。
   * `read` 只启动 30 分钟缄默，不代表完成；冷却到期后未完成条目会再次出现。
   */
  internal suspend fun applyOptimisticBlackBoxAction(
    appWidgetId: Int,
    entryId: String,
    action: BlackBoxEntryAction,
    event: NanoflowWidgetReplayEvent,
  ): WidgetOptimisticResult<WidgetBlackBoxOptimisticSnapshot> =
    store.readOptimisticSummary(appWidgetId, event.ownerDeviceId, event.bindingGeneration, event).mapCommitted { source ->
      val cached = source.summary
      val privacyMode = store.isPrivacyModeEnabled()
      val gateEntries = resolveRenderableGateEntries(cached, privacyMode)
      val selectedGateIndex = if (gateEntries.isEmpty()) {
        0
      } else {
        resolveGatePageIndex(appWidgetId, gateEntries)
      }
      val previousSelectedEntryId = store.readGateSelectedEntryId(appWidgetId)
      val optimisticPatch = buildOptimisticBlackBoxActionPatch(
        blackBox = cached.blackBox,
        entryId = entryId,
        action = action,
        gateEntries = gateEntries,
        selectedGateIndex = selectedGateIndex,
        previousSelectedEntryId = previousSelectedEntryId,
      ) ?: return@mapCommitted source.currentNoSnapshot()
      val patchedBlackBox = optimisticPatch.blackBox
      // 缓存没有下一条可展示条目时仍须立即移走已操作卡片，避免旧按钮继续提交同一条记录。
      // 此时 renderer 会显示真实的待处理数量占位；随后权威刷新再补入下一页条目。
      if (!hasActionableOptimisticGateEntry(patchedBlackBox, privacyMode)) {
        NanoflowWidgetTelemetry.info(
          "widget_black_box_action_optimistic_pending_placeholder",
          mapOf(
            "appWidgetId" to appWidgetId,
            "entryId" to NanoflowWidgetTelemetry.redactId(entryId),
            "action" to action.wireValue,
            "pendingCount" to patchedBlackBox.pendingCount,
          ),
        )
      }
      val patched = cached.copy(
        blackBox = patchedBlackBox,
      )
      val shouldAdvanceSelection = previousSelectedEntryId == entryId || previousSelectedEntryId.isNullOrBlank() ||
        cached.blackBox.gatePreview.entryId == entryId
      val selectedEntryId = if (shouldAdvanceSelection) optimisticPatch.nextSelectedEntryId else previousSelectedEntryId
      val committed = WidgetBlackBoxOptimisticSnapshot(source, previousSelectedEntryId)
      store.commitOptimisticSummary(appWidgetId, source, patched, committed) {
        val key = gateSelectedEntryIdKey(appWidgetId)
        selectedEntryId?.let { this[key] = it } ?: remove(key)
      }.publishIfCommitted(source.ticket) {
        NanoflowWidgetTelemetry.info(
          "widget_black_box_action_optimistic_applied",
          mapOf(
            "appWidgetId" to appWidgetId,
            "entryId" to NanoflowWidgetTelemetry.redactId(entryId),
            "action" to action.wireValue,
            "pendingCount" to patched.blackBox.pendingCount,
            "unreadCount" to resolveBlackBoxUnreadCount(patched),
          ),
        )
      }
    }

  internal suspend fun rollbackOptimisticBlackBoxAction(
    appWidgetId: Int,
    snapshot: WidgetBlackBoxOptimisticSnapshot,
  ): WidgetOptimisticResult<Unit> = store.commitOptimisticSummary(
    appWidgetId,
    snapshot.source,
    snapshot.source.summary,
    Unit,
  ) {
    val key = gateSelectedEntryIdKey(appWidgetId)
    snapshot.selectedEntryId?.let { this[key] = it } ?: remove(key)
  }

  /**
   * Focus C 位点击：本地先把目标槽位提到 #1，同时保留主/副任务属性，
   * 让桌面小组件立即反馈；随后 widget-focus-action 会改写云端快照作为权威状态。
   */
  internal suspend fun applyOptimisticFocusPromotion(
    appWidgetId: Int,
    taskId: String,
  ): WidgetOptimisticResult<WidgetFocusOptimisticSnapshot> =
    store.readOptimisticSummary(appWidgetId).mapCommitted { source ->
      val cached = source.summary
      if (cached.focus.active != true || !cached.focus.valid) return@mapCommitted source.currentNoSnapshot()
      val visibleTasks = resolveVisibleCommandCenterTasks(cached)
      if (visibleTasks.firstOrNull()?.taskId == taskId) return@mapCommitted source.currentNoSnapshot()

      val target = visibleTasks.firstOrNull { it.taskId == taskId }
        ?: return@mapCommitted source.currentNoSnapshot()
      if (!target.valid) return@mapCommitted source.currentNoSnapshot()
      val reorderedTasks = buildList {
        add(target)
        addAll(visibleTasks.filterNot { it.taskId == taskId })
      }
      val previousSelectedTaskIndex = store.readSelectedTaskIndex(appWidgetId)
      val patched = patchSummaryWithVisibleCommandTasks(cached, reorderedTasks)
      val committed = WidgetFocusOptimisticSnapshot(source, previousSelectedTaskIndex)
      store.commitOptimisticSummary(appWidgetId, source, patched, committed) {
        this[selectedTaskIndexKey(appWidgetId)] = 0
      }.publishIfCommitted(source.ticket) {
        NanoflowWidgetTelemetry.info(
          "widget_focus_promote_optimistic_applied",
          mapOf(
            "appWidgetId" to appWidgetId,
            "taskId" to NanoflowWidgetTelemetry.redactId(taskId),
            "dockItemCount" to reorderedTasks.drop(1).size,
          ),
        )
      }
    }

  suspend fun isVisibleCommandCenterTaskPromotable(appWidgetId: Int, taskId: String): Boolean {
    if (store.ownerRecoveryRequired(appWidgetId)) return false
    val cached = store.readSummary(appWidgetId) ?: return false
    return resolveVisibleCommandCenterTasks(cached).any { visibleTask ->
      visibleTask.taskId == taskId && visibleTask.valid
    }
  }

  internal suspend fun applyOptimisticFocusCompletion(
    appWidgetId: Int,
    taskId: String,
  ): WidgetOptimisticResult<WidgetFocusOptimisticSnapshot> =
    store.readOptimisticSummary(appWidgetId).mapCommitted { source ->
      val cached = source.summary
      if (cached.focus.active != true || !cached.focus.valid) return@mapCommitted source.currentNoSnapshot()
      val visibleTasks = resolveVisibleCommandCenterTasks(cached)
      val target = visibleTasks.firstOrNull() ?: return@mapCommitted source.currentNoSnapshot()
      if (target.taskId != taskId || !target.valid) return@mapCommitted source.currentNoSnapshot()

      val remainingTasks = visibleTasks.drop(1).mapIndexed { index, task ->
        if (target.isMain && visibleTasks.drop(1).none { it.isMain } && index == 0) {
          task.copy(isMain = true)
        } else {
          task
        }
      }
      val previousSelectedTaskIndex = store.readSelectedTaskIndex(appWidgetId)
      val previousWaitMenuOpen = store.readFocusWaitMenuOpen(appWidgetId)
      val patched = patchSummaryWithVisibleCommandTasks(cached, remainingTasks)
      val committed = WidgetFocusOptimisticSnapshot(source, previousSelectedTaskIndex, previousWaitMenuOpen)
      store.commitOptimisticSummary(appWidgetId, source, patched, committed) {
        this[selectedTaskIndexKey(appWidgetId)] = 0
        this[focusWaitMenuOpenKey(appWidgetId)] = false
        this[pendingFocusMutationActionKey(appWidgetId)] = FOCUS_MUTATION_COMPLETE
        this[pendingFocusMutationIssuedAtKey(appWidgetId)] = System.currentTimeMillis()
      }.publishIfCommitted(source.ticket) {
        NanoflowWidgetTelemetry.info(
          "widget_focus_complete_optimistic_applied",
          mapOf(
            "appWidgetId" to appWidgetId,
            "taskId" to NanoflowWidgetTelemetry.redactId(taskId),
            "remainingVisibleCount" to remainingTasks.size,
          ),
        )
      }
    }

  internal suspend fun applyOptimisticFocusWait(
    appWidgetId: Int,
    taskId: String,
    waitMinutes: Int,
  ): WidgetOptimisticResult<WidgetFocusOptimisticSnapshot> =
    store.readOptimisticSummary(appWidgetId).mapCommitted { source ->
      val cached = source.summary
      if (cached.focus.active != true || !cached.focus.valid) return@mapCommitted source.currentNoSnapshot()
      val visibleTasks = resolveVisibleCommandCenterTasks(cached)
      val target = visibleTasks.firstOrNull() ?: return@mapCommitted source.currentNoSnapshot()
      if (target.taskId != taskId || !target.valid) return@mapCommitted source.currentNoSnapshot()

      val normalizedWait = waitMinutes.coerceAtLeast(1)
      val waitEndAt = Instant.now().plus(Duration.ofMinutes(normalizedWait.toLong())).toString()
      val suspended = target.copy(
        waitMinutes = normalizedWait,
        waitEndAt = waitEndAt,
        waitExpired = false,
      )
      val reorderedTasks = visibleTasks.drop(1) + suspended
      val previousSelectedTaskIndex = store.readSelectedTaskIndex(appWidgetId)
      val previousWaitMenuOpen = store.readFocusWaitMenuOpen(appWidgetId)
      val patched = patchSummaryWithVisibleCommandTasks(cached, reorderedTasks)
      val committed = WidgetFocusOptimisticSnapshot(source, previousSelectedTaskIndex, previousWaitMenuOpen)
      store.commitOptimisticSummary(appWidgetId, source, patched, committed) {
        this[selectedTaskIndexKey(appWidgetId)] = 0
        this[focusWaitMenuOpenKey(appWidgetId)] = false
        this[pendingFocusMutationActionKey(appWidgetId)] = FOCUS_MUTATION_WAIT
        this[pendingFocusMutationIssuedAtKey(appWidgetId)] = System.currentTimeMillis()
      }.publishIfCommitted(source.ticket) {
        NanoflowWidgetTelemetry.info(
          "widget_focus_wait_optimistic_applied",
          mapOf(
            "appWidgetId" to appWidgetId,
            "taskId" to NanoflowWidgetTelemetry.redactId(taskId),
            "waitMinutes" to normalizedWait,
          ),
        )
      }
    }

  internal suspend fun rollbackOptimisticFocusPromotion(
    appWidgetId: Int,
    snapshot: WidgetFocusOptimisticSnapshot,
  ): WidgetOptimisticResult<Unit> = store.commitOptimisticSummary(
    appWidgetId,
    snapshot.source,
    snapshot.source.summary,
    Unit,
  ) {
    this[selectedTaskIndexKey(appWidgetId)] = snapshot.selectedTaskIndex
    this[focusWaitMenuOpenKey(appWidgetId)] = snapshot.focusWaitMenuOpen
    remove(pendingFocusMutationActionKey(appWidgetId))
    remove(pendingFocusMutationIssuedAtKey(appWidgetId))
  }

  internal suspend fun isFocusActionScopeCurrent(
    appWidgetId: Int, sessionId: String?, event: NanoflowWidgetReplayEvent? = null,
  ): Boolean = (event == null || store.isReplayInstallationCurrent(event)) && store.isFocusActionScopeCurrent(appWidgetId, sessionId)

  private suspend fun postFocusAction(bearerToken: String, body: String): HttpResponse {
    val url = "${resolveWidgetSupabaseUrl()}/functions/v1/widget-focus-action"
    return focusActionTransport?.invoke(url, bearerToken, body) ?: postJson(url, bearerToken, body)
  }

  internal suspend fun settlePreviouslyAttemptedFocusAction(
    event: NanoflowWidgetReplayEvent,
  ): NanoflowWidgetFocusMutationDelivery? {
    if (event.attemptCount < 2) return null
    val action = widgetFocusRemoteAction(event.focusAction) ?: return null
    val binding = store.readBinding()
    if (binding?.deviceId != event.ownerDeviceId || binding.bindingGeneration != event.bindingGeneration) {
      return NanoflowWidgetFocusMutationDelivery.NoPublication()
    }
    val request = WidgetFocusPromoteRequestPayload(
      action = "inspect-receipt", taskId = event.taskId,
      waitMinutes = event.waitMinutes.takeIf { action == "wait-front" },
      operationId = event.operationId, originBindingGeneration = event.bindingGeneration,
      focusSessionId = event.focusSessionId, receiptAction = action,
    )
    val response = try {
      postFocusAction(binding.widgetToken, json.encodeToString(request))
    } catch (error: CancellationException) {
      throw error
    } catch (_: Exception) {
      return NanoflowWidgetFocusMutationDelivery.NoPublication()
    }
    return classifyWidgetFocusReceipt(response.statusCode, response.body, event, action)
  }

  suspend fun promoteFocusSecondaryTask(appWidgetId: Int, taskId: String, operationId: String? = null, originBindingGeneration: Int? = null, focusSessionId: String? = null, event: NanoflowWidgetReplayEvent? = null): Boolean {
    if (store.ownerRecoveryRequired(appWidgetId)) return false
    if (focusSessionId == null || !isFocusActionScopeCurrent(appWidgetId, focusSessionId, event)) return false
    val cached = store.readSummary(appWidgetId)
    val target = cached?.let { summary ->
      resolveVisibleCommandCenterTasks(summary).firstOrNull { visibleTask -> visibleTask.taskId == taskId }
    }
    if (target == null || !target.valid) {
      NanoflowWidgetTelemetry.warn(
        "widget_focus_promote_failure",
        mapOf(
          "appWidgetId" to appWidgetId,
          "taskId" to NanoflowWidgetTelemetry.redactId(taskId),
          "reason" to "task-not-promotable",
        ),
      )
      return false
    }

    val binding = store.readBinding()
    if (binding == null) {
      NanoflowWidgetTelemetry.warn(
        "widget_focus_promote_failure",
        mapOf(
          "appWidgetId" to appWidgetId,
          "reason" to "binding-missing",
          "taskId" to NanoflowWidgetTelemetry.redactId(taskId),
        ),
      )
      return false
    }

    val requestBody = json.encodeToString(
      WidgetFocusPromoteRequestPayload(
        action = "promote-secondary",
        taskId = taskId,
        operationId = operationId,
        originBindingGeneration = originBindingGeneration,
        focusSessionId = focusSessionId,
        instanceId = event?.appWidgetInstanceId?.takeIf(String::isNotBlank), activationId = event?.appWidgetActivationId?.takeIf(String::isNotBlank),
      ),
    )

    val response = try {
      postFocusAction(binding.widgetToken, requestBody)
    } catch (cancelled: CancellationException) {
      throw cancelled
    } catch (error: Exception) {
      NanoflowWidgetTelemetry.warn(
        "widget_focus_promote_failure",
        mapOf(
          "appWidgetId" to appWidgetId,
          "taskId" to NanoflowWidgetTelemetry.redactId(taskId),
          "reason" to "transport-failed",
        ),
        error,
      )
      return false
    }

    val applied = response.statusCode in 200..299
    if (!applied || !isExactWidgetFocusApplyAck(response.body, operationId, "promote-secondary", taskId)) {
      if (isTerminalWidgetFocusTargetChange(response.statusCode, response.body)) throw WidgetFocusTargetChanged()
      NanoflowWidgetTelemetry.warn(
        "widget_focus_promote_failure",
        mapOf(
          "appWidgetId" to appWidgetId,
          "taskId" to NanoflowWidgetTelemetry.redactId(taskId),
          "reason" to if (applied) "invalid-ack" else "remote-rejected",
          "statusCode" to response.statusCode,
        ),
      )
      return false
    }

    NanoflowWidgetTelemetry.info(
      "widget_focus_promote_success",
      mapOf(
        "appWidgetId" to appWidgetId,
        "taskId" to NanoflowWidgetTelemetry.redactId(taskId),
      ),
    )
    return true
  }

  suspend fun completeFrontFocusTask(appWidgetId: Int, taskId: String, operationId: String? = null, originBindingGeneration: Int? = null, focusSessionId: String? = null, event: NanoflowWidgetReplayEvent? = null): Boolean {
    return invokeFocusAction(
      appWidgetId = appWidgetId,
      action = "complete-front",
      taskId = taskId,
      waitMinutes = null,
      telemetryName = "widget_focus_complete",
      operationId = operationId,
      originBindingGeneration = originBindingGeneration,
      focusSessionId = focusSessionId, event = event,
    )
  }

  suspend fun suspendFrontFocusTask(appWidgetId: Int, taskId: String, waitMinutes: Int, operationId: String? = null, originBindingGeneration: Int? = null, focusSessionId: String? = null, event: NanoflowWidgetReplayEvent? = null): Boolean {
    return invokeFocusAction(
      appWidgetId = appWidgetId,
      action = "wait-front",
      taskId = taskId,
      waitMinutes = waitMinutes.coerceAtLeast(1),
      telemetryName = "widget_focus_wait",
      operationId = operationId,
      originBindingGeneration = originBindingGeneration,
      focusSessionId = focusSessionId, event = event,
    )
  }

  private suspend fun invokeFocusAction(
    appWidgetId: Int,
    action: String,
    taskId: String,
    waitMinutes: Int?,
    telemetryName: String,
    operationId: String? = null,
    originBindingGeneration: Int? = null,
    focusSessionId: String? = null, event: NanoflowWidgetReplayEvent? = null,
  ): Boolean {
    if (store.ownerRecoveryRequired(appWidgetId)) return false
    if (focusSessionId == null || !isFocusActionScopeCurrent(appWidgetId, focusSessionId, event)) return false
    val binding = store.readBinding()
    if (binding == null) {
      NanoflowWidgetTelemetry.warn(
        "${telemetryName}_failure",
        mapOf(
          "appWidgetId" to appWidgetId,
          "reason" to "binding-missing",
          "taskId" to NanoflowWidgetTelemetry.redactId(taskId),
        ),
      )
      return false
    }

    val requestBody = json.encodeToString(
      WidgetFocusPromoteRequestPayload(
        action = action,
        taskId = taskId,
        waitMinutes = waitMinutes,
        operationId = operationId,
        originBindingGeneration = originBindingGeneration,
        focusSessionId = focusSessionId,
        instanceId = event?.appWidgetInstanceId?.takeIf(String::isNotBlank), activationId = event?.appWidgetActivationId?.takeIf(String::isNotBlank),
      ),
    )

    val response = try {
      postFocusAction(binding.widgetToken, requestBody)
    } catch (cancelled: CancellationException) {
      throw cancelled
    } catch (error: Exception) {
      NanoflowWidgetTelemetry.warn(
        "${telemetryName}_failure",
        mapOf(
          "appWidgetId" to appWidgetId,
          "taskId" to NanoflowWidgetTelemetry.redactId(taskId),
          "reason" to "transport-failed",
        ),
        error,
      )
      return false
    }

    val applied = response.statusCode in 200..299
    if (!applied || !isExactWidgetFocusApplyAck(response.body, operationId, action, taskId)) {
      if (isTerminalWidgetFocusTargetChange(response.statusCode, response.body)) throw WidgetFocusTargetChanged()
      NanoflowWidgetTelemetry.warn(
        "${telemetryName}_failure",
        mapOf(
          "appWidgetId" to appWidgetId,
          "taskId" to NanoflowWidgetTelemetry.redactId(taskId),
          "reason" to if (applied) "invalid-ack" else "remote-rejected",
          "statusCode" to response.statusCode,
        ),
      )
      return false
    }

    NanoflowWidgetTelemetry.info(
      "${telemetryName}_success",
      mapOf(
        "appWidgetId" to appWidgetId,
        "taskId" to NanoflowWidgetTelemetry.redactId(taskId),
        "waitMinutes" to waitMinutes,
      ),
    )
    return true
  }

  internal suspend fun markBlackBoxEntry(
    appWidgetId: Int, entryId: String, action: BlackBoxEntryAction,
    ownerDeviceId: String, operationId: String, originBindingGeneration: Int,
    event: NanoflowWidgetReplayEvent? = null,
  ): WidgetGateDelivery {
    if (event != null && !store.isReplayInstallationCurrent(event)) return WidgetGateDelivery.REJECTED
    if (store.ownerRecoveryRequired(appWidgetId)) return WidgetGateDelivery.REJECTED
    val binding = store.readBinding()
    if (binding == null) {
      NanoflowWidgetTelemetry.warn(
        "widget_black_box_action_failure",
        mapOf(
          "appWidgetId" to appWidgetId,
          "reason" to "binding-missing",
          "action" to action.wireValue,
        ),
      )
      return WidgetGateDelivery.REJECTED
    }

    if (binding.deviceId != ownerDeviceId || binding.bindingGeneration != originBindingGeneration) {
      NanoflowWidgetTelemetry.warn(
        "widget_black_box_action_failure",
        mapOf("appWidgetId" to appWidgetId, "reason" to "binding-changed", "action" to action.wireValue),
      )
      return WidgetGateDelivery.REJECTED
    }

    val requestBody = json.encodeToString(
      WidgetBlackBoxActionRequestPayload(
        entryId = entryId,
        action = action.wireValue,
        operationId = operationId,
        originBindingGeneration = originBindingGeneration,
        instanceId = event?.appWidgetInstanceId,
        activationId = event?.appWidgetActivationId,
      ),
    )

    val response = runCatching {
      postJson(
        url = "${resolveWidgetSupabaseUrl()}/functions/v1/widget-black-box-action",
        bearerToken = binding.widgetToken,
        body = requestBody,
      )
    }.getOrElse { error ->
      if (error is CancellationException) throw error
      NanoflowWidgetTelemetry.warn(
        "widget_black_box_action_failure",
        mapOf(
          "appWidgetId" to appWidgetId,
          "entryId" to NanoflowWidgetTelemetry.redactId(entryId),
          "action" to action.wireValue,
          "reason" to "transport-failed",
        ),
        error,
      )
      return WidgetGateDelivery.RETRY
    }

    val delivery = classifyWidgetGateDelivery(response.statusCode, response.body, entryId, action, operationId)
    if (delivery != WidgetGateDelivery.CONFIRMED) {
      NanoflowWidgetTelemetry.warn(
        "widget_black_box_action_failure",
        mapOf(
          "appWidgetId" to appWidgetId,
          "entryId" to NanoflowWidgetTelemetry.redactId(entryId),
          "action" to action.wireValue,
          "reason" to "http-${response.statusCode}",
        ),
      )
      return delivery
    }

    NanoflowWidgetTelemetry.info(
      "widget_black_box_action_success",
      mapOf(
        "appWidgetId" to appWidgetId,
        "entryId" to NanoflowWidgetTelemetry.redactId(entryId),
        "action" to action.wireValue,
      ),
    )
    return WidgetGateDelivery.CONFIRMED
  }
  internal suspend fun readFocusSessionPage(
    appWidgetId: Int,
    after: String? = null,
    request: suspend (String, String, String) -> Pair<Int, String> = { url, bearer, body ->
      val response = postJson(url, bearer, body)
      response.statusCode to response.body
    },
  ): WidgetScopedFocusSessionPage? = readWidgetFocusPickerPage(
    store, json, appWidgetId, after, ::resolveWidgetSupabaseUrl, ::isBindingExpired, request,
  )

  internal suspend fun selectFocusSession(
    page: WidgetScopedFocusSessionPage,
    sessionId: String,
  ): WidgetFocusPickerSelectionResult {
    if (page.sessions.none { it.id == sessionId } || isBindingExpired(page.scope.binding)) {
      return WidgetFocusPickerSelectionResult.UNAVAILABLE
    }
    return store.saveFocusPickerSelection(page.scope, sessionId)
  }

  internal suspend fun refreshSummary(
    appWidgetId: Int,
    dueWait: NanoflowWidgetFocusWaitRefresh.Deadline? = null,
    onCommitted: ((NanoflowWidgetAuthoritativeRefreshTicket) -> Unit)? = null,
  ): WidgetSummaryResponse {
    val attempt = store.beginAuthoritativeRefresh(appWidgetId, prepareInstance = true)
    if (store.ownerRecoveryRequired(appWidgetId)) {
      publishAuthoritativeRefreshIfCurrent(attempt.ticket) { onCommitted?.invoke(attempt.ticket) }
      return WidgetSummaryResponse(
        trustState = "auth-required",
        error = "Widget 绑定需要显式恢复",
        code = "WIDGET_BOOTSTRAP_REQUIRED",
        degradedReasons = listOf("owner-recovery-required"),
      )
    }
    val binding = attempt.binding
    if (binding == null) {
      publishAuthoritativeRefreshIfCurrent(attempt.ticket) { onCommitted?.invoke(attempt.ticket) }
      return attempt.summary?.takeIf { it.trustState == "auth-required" } ?: WidgetSummaryResponse(
        trustState = "auth-required",
        error = "Widget 尚未完成 bootstrap",
        code = "WIDGET_BOOTSTRAP_REQUIRED",
        degradedReasons = listOf("bootstrap-required"),
      )
    }

    // Registration clears the local pending instance and advances the epoch of any cached refusal.
    val setupSummary = attempt.summary
    if (setupSummary != null && setupSummary.requiresWidgetRegistration()) {
      publishAuthoritativeRefreshIfCurrent(attempt.ticket) { onCommitted?.invoke(attempt.ticket) }
      return setupSummary
    }

    dueWait?.let { NanoflowWidgetFocusWaitRefresh.renderDue(context, this, store, attempt, it) }

    val activeBackoff = store.activeSummaryBackoff()
    if (activeBackoff != null) {
      val paused = activeBackoff == WidgetSummaryBackoff.REFRESH_DISABLED
      attempt.ticket.retryRequired = !paused
      val fallback = attempt.summary ?: WidgetSummaryResponse(
        trustState = "provisional",
        code = if (paused) "WIDGET_REFRESH_DISABLED" else "RATE_LIMITED",
      )
      publishAuthoritativeRefreshIfCurrent(attempt.ticket) {
        onCommitted?.invoke(attempt.ticket)
        NanoflowWidgetTelemetry.warn(
          "widget_summary_fetch_failure",
          mapOf(
            "appWidgetId" to appWidgetId,
            "code" to fallback.code,
            "reason" to if (paused) "refresh-disabled-backoff-active" else "rate-limit-backoff-active",
            "sourceState" to fallback.sourceState,
            "trustState" to fallback.trustState,
          ),
        )
      }
      return fallback
    }

    val instanceId = requireNotNull(attempt.instanceId)
    val cachedSummary = attempt.summary
    val focusSessionId = attempt.requestedFocusSession(System.currentTimeMillis())
    val pendingPushToken = store.readPendingPushToken()?.trim()?.takeIf { it.isNotBlank() }
    val requestBody = buildSummaryRequestBody(
      json,
      cachedSummary,
      instanceId,
      appWidgetId.toString(),
      focusSessionId,
      pendingPushToken,
    )
    if (!attempt.ticket.isCurrent()) return cachedSummary ?: WidgetSummaryResponse()

    NanoflowWidgetTelemetry.info(
      "widget_summary_fetch_started",
      mapOf(
        "appWidgetId" to appWidgetId,
        "hasCachedSummary" to (cachedSummary != null),
        "instanceId" to NanoflowWidgetTelemetry.redactId(instanceId),
        "explicitFocusSession" to (focusSessionId != null),
      ),
    )

    val response = try {
      val url = "${resolveWidgetSupabaseUrl()}/functions/v1/widget-summary"
      summaryTransport?.invoke(url, binding.widgetToken, requestBody)
        ?: postJson(url, binding.widgetToken, requestBody)
    } catch (error: Throwable) {
      error.rethrowWidgetRefreshCancellation()
      val fallback = buildTransportFallback(cachedSummary, error).also { attempt.ticket.retryRequired = true }
      val committedTicket = store.commitAuthoritativeRefresh(
        attempt.ticket,
        NanoflowWidgetAuthoritativeRefreshCommit(summary = fallback),
      ) ?: return fallback
      publishAuthoritativeRefreshIfCurrent(committedTicket) {
        onCommitted?.invoke(committedTicket)
        NanoflowWidgetTelemetry.warn(
          "widget_summary_fetch_failure",
          mapOf(
            "appWidgetId" to appWidgetId,
            "code" to fallback.code,
            "hasCachedSummary" to (cachedSummary != null),
            "instanceId" to NanoflowWidgetTelemetry.redactId(instanceId),
            "reason" to "transport-failed",
            "sourceState" to fallback.sourceState,
            "trustState" to fallback.trustState,
          ),
          error,
        )
      }
      return fallback
    }

    var parseFailure: Throwable? = null
    val summary = try {
      decodeWidgetSummaryResponse(json, response.statusCode, response.body)
    } catch (error: Throwable) {
      error.rethrowWidgetRefreshCancellation()
      parseFailure = error
      WidgetSummaryResponse(
        trustState = "untrusted",
        error = "无法解析 widget-summary 响应",
        code = "WIDGET_SUMMARY_INVALID",
        degradedReasons = listOf("summary-parse-failed"),
      )
    }
    val refreshDisabled = response.statusCode == 503 && summary.code == "WIDGET_REFRESH_DISABLED"
    val rateLimited = response.statusCode == 429
    val retrySummary = !refreshDisabled && (
      parseFailure != null || rateLimited || response.statusCode in 500..599 || response.statusCode == 408
    )
    if (retrySummary) attempt.ticket.retryRequired = true
    val pushTokenRegistrationConfirmed = pendingPushToken != null
      && response.statusCode in 200..299
      && parseFailure == null
      && summary.pushTokenStatus == "registered"
    val pushTokenRegistrationRejected = pendingPushToken != null
      && !retrySummary
      && parseFailure == null
      && summary.pushTokenStatus == "rejected"
    val normalizedSummary = if (retrySummary) {
      buildRetryableSummaryFallback(response.statusCode, parseFailure != null, summary, cachedSummary)
    } else if (
      focusSessionId != null && response.statusCode in 200..299 && parseFailure == null &&
      summary.code == null && !summary.matchesWidgetFocusRequest(focusSessionId)
    ) {
      attempt.ticket.retryRequired = true
      buildTransportFallback(
        cachedSummary, IllegalStateException("Unexpected Focus session"),
        reason = "focus-session-scope-mismatch", code = "WIDGET_SUMMARY_FOCUS_SESSION_MISMATCH",
      )
    } else {
      preserveCachedContextForTransientSummary(summary, cachedSummary)
    }
    val scopedSummary = normalizedSummary.forWidgetFocusSelection(attempt.focusSelection)
    val hintProjection = if (attempt.focusSelection != null) {
      NanoflowWidgetFocusProjection(scopedSummary)
    } else {
      resolveEffectiveSummaryWithFocusHint(appWidgetId, normalizedSummary, requestedSessionId = focusSessionId)
    }
    val mutationProjection = resolvePendingFocusMutation(appWidgetId, scopedSummary, cachedSummary)
    val reconciledSummary = if (mutationProjection.summary.sourceState == "cloud-pending-local-focus-mutation") {
      mutationProjection.summary
    } else {
      hintProjection.summary
    }
    val durableSummary = (if (mutationProjection.summary.sourceState == "cloud-pending-local-focus-mutation") {
      mutationProjection.summary
    } else {
      scopedSummary
    }).copy(
      pushTokenStatus = null,
      pushTokenRetryable = null,
      pushTokenAcceptedAt = null,
    )
    val shouldResetWidgetContext = reconciledSummary.code in widgetContextResetCodes
    val shouldResetBinding = reconciledSummary.code in bindingResetCodes
    if (pendingPushToken != null
      && !pushTokenRegistrationConfirmed
      && !pushTokenRegistrationRejected
      && !refreshDisabled
      && !shouldResetBinding
    ) {
      // Pending token status is part of the summary protocol, independent of the
      // HTTP status. A 5xx/parse failure must keep WorkManager retry enabled.
      attempt.ticket.retryRequired = true
    }
    val retryAfter = reconciledSummary.retryAfterSeconds
    val backoffSeconds = when {
      reconciledSummary.code == "RATE_LIMITED" && retryAfter != null && retryAfter > 0 -> retryAfter
      refreshDisabled -> 30 * 60
      else -> null
    }
    val shouldClearBackoff = backoffSeconds == null && reconciledSummary.code !in transientContextPreservingCodes
    val shouldRepairPushToken = reconciledSummary.degradedReasons.contains(pushTokenRepairDegradedReason)
    if (response.statusCode in 200..299 && !retrySummary) {
      attempt.ticket.completionQuality = NanoflowWidgetTargetedRefresh.targetSettlementQuality(reconciledSummary)
    }
    val committedTicket = store.commitAuthoritativeRefresh(
      attempt.ticket,
      NanoflowWidgetAuthoritativeRefreshCommit(
        summary = durableSummary,
        clearWidgetContext = shouldResetWidgetContext,
        clearBinding = shouldResetBinding,
        backoffSeconds = backoffSeconds,
        backoffKind = if (refreshDisabled) WidgetSummaryBackoff.REFRESH_DISABLED else WidgetSummaryBackoff.RATE_LIMITED,
        clearBackoff = shouldClearBackoff,
        clearRegisteredPushToken = shouldRepairPushToken,
        clearFocusHint = hintProjection.clearHint,
        clearFocusMutation = mutationProjection.clearMutation,
        clearFocusSelection = attempt.focusSelection?.takeIf {
          it.sessionId != null && response.statusCode in 200..299 && summary.reportsExplicitFocusSelectionUnavailable()
        },
      ),
    ) ?: return reconciledSummary
    if (pushTokenRegistrationConfirmed) {
      pendingPushToken?.let { token ->
        if (store.acknowledgeRegisteredPushToken(token)) NanoflowWidgetTelemetry.info("widget_push_token_registered", mapOf("appWidgetId" to appWidgetId))
      }
    }
    val summaryTelemetryFields = mapOf(
      "appWidgetId" to appWidgetId,
      "code" to reconciledSummary.code,
      "dockCount" to reconciledSummary.dock.count,
      "focusActive" to reconciledSummary.focus.active,
      "freshnessState" to reconciledSummary.freshnessState,
      "instanceId" to NanoflowWidgetTelemetry.redactId(instanceId),
      "pendingBlackBoxCount" to reconciledSummary.blackBox.pendingCount,
      "sourceState" to reconciledSummary.sourceState,
      "statusCode" to response.statusCode,
      "trustState" to reconciledSummary.trustState,
    )

    publishAuthoritativeRefreshIfCurrent(committedTicket) {
      onCommitted?.invoke(committedTicket)
      hintProjection.publishReconciled?.invoke()
      mutationProjection.publishReconciled?.invoke()
      publishRefreshSummaryTelemetry(
        appWidgetId = appWidgetId,
        summary = reconciledSummary,
        responseStatusCode = response.statusCode,
        retryAfter = retryAfter,
        shouldResetBinding = shouldResetBinding,
        instanceId = instanceId,
        parseFailure = parseFailure,
        summaryTelemetryFields = summaryTelemetryFields,
      )
      scheduleGateReadCooldownRefreshFromSummary(appWidgetId, reconciledSummary)
      NanoflowWidgetFocusWaitRefresh.schedule(context, appWidgetId, durableSummary)
    }
    reportMissingPushTokenState(appWidgetId, reconciledSummary, committedTicket)

    return reconciledSummary
  }

  private fun publishRefreshSummaryTelemetry(
    appWidgetId: Int,
    summary: WidgetSummaryResponse,
    responseStatusCode: Int,
    retryAfter: Int?,
    shouldResetBinding: Boolean,
    instanceId: String,
    parseFailure: Throwable?,
    summaryTelemetryFields: Map<String, Any?>,
  ) {
    if (parseFailure != null) {
      NanoflowWidgetTelemetry.warn(
        "widget_summary_fetch_failure",
        mapOf(
          "appWidgetId" to appWidgetId,
          "instanceId" to NanoflowWidgetTelemetry.redactId(instanceId),
          "reason" to "summary-parse-failed",
          "statusCode" to responseStatusCode,
        ),
        parseFailure,
      )
    }
    if (shouldResetBinding) {
      NanoflowWidgetTelemetry.warn(
        "widget_token_revoked",
        mapOf(
          "appWidgetId" to appWidgetId,
          "code" to summary.code,
          "instanceId" to NanoflowWidgetTelemetry.redactId(instanceId),
        ),
      )
    }
    when {
      summary.code == "RATE_LIMITED" && retryAfter != null && retryAfter > 0 -> {
        NanoflowWidgetTelemetry.warn(
          "widget_summary_backoff_applied",
          mapOf(
            "appWidgetId" to appWidgetId,
            "code" to summary.code,
            "retryAfterSeconds" to retryAfter,
          ),
        )
      }
      summary.code == "WIDGET_REFRESH_DISABLED" -> {
        NanoflowWidgetTelemetry.warn(
          "widget_killswitch_applied",
          mapOf(
            "appWidgetId" to appWidgetId,
            "code" to summary.code,
            "reason" to "widget-refresh-disabled",
            "instanceId" to NanoflowWidgetTelemetry.redactId(instanceId),
          ),
        )
        NanoflowWidgetTelemetry.warn(
          "widget_summary_backoff_applied",
          mapOf(
            "appWidgetId" to appWidgetId,
            "code" to summary.code,
            "retryAfterSeconds" to 30 * 60,
          ),
        )
      }
    }
    if (responseStatusCode >= 400) {
      NanoflowWidgetTelemetry.warn(
        "widget_summary_fetch_failure",
        summaryTelemetryFields + mapOf("reason" to "server-response"),
      )
    } else {
      NanoflowWidgetTelemetry.info("widget_summary_fetch_success", summaryTelemetryFields)
    }
    if (summary.freshnessState == "stale") {
      NanoflowWidgetTelemetry.warn(
        "widget_stale_render",
        mapOf(
          "appWidgetId" to appWidgetId,
          "code" to summary.code,
          "sourceState" to summary.sourceState,
          "trustState" to summary.trustState,
        ),
      )
    }
    if (summary.trustState == "untrusted") {
      NanoflowWidgetTelemetry.warn(
        "widget_untrusted_render",
        mapOf(
          "appWidgetId" to appWidgetId,
          "code" to summary.code,
          "degradedReasons" to summary.degradedReasons,
          "sourceState" to summary.sourceState,
        ),
      )
    }
  }

  private fun scheduleGateReadCooldownRefreshFromSummary(appWidgetId: Int, summary: WidgetSummaryResponse) {
    if (summary.focus.active == true) {
      return
    }

    val nextReviewAt = summary.blackBox.nextReviewAt?.takeIf { it.isNotBlank() } ?: return
    val reviewInstant = runCatching { Instant.parse(nextReviewAt) }.getOrNull() ?: return
    val delayMs = Duration.between(Instant.now(), reviewInstant).toMillis().coerceAtLeast(0L)
    NanoflowWidgetRefreshWorker.scheduleGateReadCooldownRefresh(context, appWidgetId, delayMs)
  }

  suspend fun buildRenderModel(appWidgetId: Int): WidgetRenderModel =
    buildRenderModelInternal(appWidgetId, preparation = null)

  internal suspend fun buildAuthoritativeRenderModel(
    appWidgetId: Int,
    ticket: NanoflowWidgetAuthoritativeRefreshTicket,
  ): WidgetRenderModel? {
    if (!ticket.isCurrent()) return null
    val preparation = NanoflowWidgetAuthoritativeRenderPreparation()
    val model = buildRenderModelInternal(appWidgetId, preparation)
    return model.takeIf { store.commitAuthoritativeRenderPreparation(ticket, preparation) }
  }

  private suspend fun buildRenderModelInternal(
    appWidgetId: Int,
    preparation: NanoflowWidgetAuthoritativeRenderPreparation?,
  ): WidgetRenderModel {
    val storedBucket = store.readSizeBucket(appWidgetId)
    val sizeBucket = if (preparation != null || storedBucket == null) {
      resolveSizeBucket(appWidgetId, preparation, storedBucket)
    } else storedBucket
    val sizeTier = when (sizeBucket) {
      "4x3" -> WidgetSizeTier.LARGE
      "4x2" -> WidgetSizeTier.MEDIUM
      else -> WidgetSizeTier.SMALL
    }
    // 兼容旧字段：仅 SMALL 视为 compact，避免大尺寸误用紧凑布局
    val compact = sizeTier == WidgetSizeTier.SMALL
    if (store.ownerRecoveryRequired(appWidgetId)) {
      return buildWidgetStateRenderModel(
        context, title = context.getString(R.string.nanoflow_widget_recovery_title),
        supportingLine = context.getString(R.string.nanoflow_widget_recovery_detail),
        statusLine = context.getString(R.string.nanoflow_widget_recovery_status),
        compact = compact,
        sizeTier = sizeTier,
        tone = WidgetVisualTone.SETUP,
        statusBadge = context.getString(R.string.nanoflow_widget_badge_setup),
        showSetup = true,
      )
    }
    val binding = store.readBinding()
    val storedSummary = if (preparation == null) store.readSummary(appWidgetId)
      else store.readSummaryForAuthoritativeRender(appWidgetId)
    if (storedSummary == null) {
      return if (binding != null && !isBindingExpired(binding)) {
        buildWidgetStateRenderModel(
          context, title = context.getString(R.string.nanoflow_widget_sync_ready_title),
          supportingLine = context.getString(R.string.nanoflow_widget_sync_ready_detail),
          statusLine = context.getString(R.string.nanoflow_widget_syncing),
          compact = compact,
          sizeTier = sizeTier,
          tone = WidgetVisualTone.FOCUS,
          statusBadge = context.getString(R.string.nanoflow_widget_badge_syncing),
        )
      } else {
        buildWidgetStateRenderModel(
          context, title = context.getString(R.string.nanoflow_widget_setup_title),
          supportingLine = context.getString(R.string.nanoflow_widget_setup_detail),
          statusLine = context.getString(R.string.nanoflow_widget_setup_required),
          compact = compact,
          sizeTier = sizeTier,
          tone = WidgetVisualTone.SETUP,
          statusBadge = context.getString(R.string.nanoflow_widget_badge_setup),
          showSetup = true,
        )
      }
    }
    val displaySummary = effectiveSummaryWithFocusHint(appWidgetId, storedSummary, preparation)
    val summary = if (binding == null) displaySummary else store.projectPendingWidgetGateActions(displaySummary, appWidgetId, binding)
    val canChooseFocusSession = binding != null && !isBindingExpired(binding) &&
      (summary.degradedReasons.any { it == "ambiguous-active-session" || it == "selected-focus-session-unavailable" } ||
        store.readFocusSelection(appWidgetId) != null)

    val showAuthRequired = summary.trustState == "auth-required"
    val showSetup = summary.code in bootstrapRequiredCodes
    val showUntrusted = summary.trustState == "untrusted"

    if (showSetup) {
      return buildWidgetStateRenderModel(
        context, title = context.getString(R.string.nanoflow_widget_setup_title),
        supportingLine = buildSetupSupportingLine(summary.code),
        statusLine = buildSetupStatusLine(summary),
        compact = compact,
        sizeTier = sizeTier,
        tone = WidgetVisualTone.SETUP,
        statusBadge = context.getString(R.string.nanoflow_widget_badge_setup),
        showSetup = true,
      )
    }

    if (showAuthRequired) {
      return buildWidgetStateRenderModel(
        context, title = context.getString(R.string.nanoflow_widget_auth_required),
        supportingLine = context.getString(R.string.nanoflow_widget_auth_detail),
        statusLine = buildStatusLine(summary),
        compact = compact,
        sizeTier = sizeTier,
        tone = WidgetVisualTone.AUTH,
        statusBadge = context.getString(R.string.nanoflow_widget_badge_auth),
        showAuthRequired = true,
      )
    }

    if (summary.code == "WIDGET_REFRESH_DISABLED") {
      return buildWidgetStateRenderModel(
        context, title = context.getString(R.string.nanoflow_widget_refresh_disabled_title),
        supportingLine = context.getString(R.string.nanoflow_widget_refresh_disabled_detail),
        statusLine = buildStatusLine(summary),
        compact = compact,
        sizeTier = sizeTier,
        tone = WidgetVisualTone.UNTRUSTED,
        statusBadge = context.getString(R.string.nanoflow_widget_badge_paused),
      )
    }

    if (showUntrusted) {
      return buildWidgetStateRenderModel(
        context, title = context.getString(R.string.nanoflow_widget_untrusted_title),
        supportingLine = context.getString(R.string.nanoflow_widget_untrusted_detail),
        statusLine = buildStatusLine(summary),
        compact = compact,
        sizeTier = sizeTier,
        tone = WidgetVisualTone.UNTRUSTED,
        statusBadge = context.getString(R.string.nanoflow_widget_badge_untrusted),
        showUntrusted = true,
      )
    }

    val statusLine = buildStatusLine(summary)
    val statusBadge = buildStatusBadge(summary)
    val privacyMode = if (preparation == null) store.isPrivacyModeEnabled()
      else store.readPrivacyModeForAuthoritativeRender()
    val gateEntries = resolveRenderableGateEntries(summary, privacyMode)
    val hasFocusState = summary.focus.active == true && summary.focus.valid
    val gateQueueCount = resolveGateQueueCount(summary)
    val showCounts = summary.dock.count > 0 || gateQueueCount > 0
    val showIdleDockSelectionState = !hasFocusState
      && summary.dock.count > 0
      && gateEntries.isEmpty()
      && gateQueueCount == 0
    // 2026-05-01 大门逻辑完善：
    //   * 非空大门 = `!focus && (gateEntries 非空 或 pendingCount>0)` → 整卡点击不进入项目（OPEN_FOCUS_TOOLS），
    //     仅 已读/完成 双按钮通过深链直通 mark-gate-read/complete 改写黑匣子状态。
    //   * 已读条目只在 30 分钟 read cooldown 内从 gateEntries 消失；到期后仍未完成则再次显示。
    //   * 空大门（全部完成清空后）= `!focus && gateEntries.isEmpty() && pendingCount==0` →
    //     渲染空状态大卡（🚪 + 暂无未完成任务 + 点击进入项目），整卡点击走 OPEN_WORKSPACE。
    //   * 专注模式所有任务完成时，服务端需将 focus.active=false（此处依赖后端信号）；
    //     当 focus 不再 active 且无黑匣子时走空大门路径，视觉上自动切换到大门视图。
    val isGateEmpty = !hasFocusState
      && !showIdleDockSelectionState
      && gateEntries.isEmpty()
      && gateQueueCount == 0
    val isGateMode = !hasFocusState
      && !showIdleDockSelectionState
      && (gateEntries.isNotEmpty() || gateQueueCount > 0 || isGateEmpty)
    val metricsLine = buildMetricsLine(summary)

    if (isGateMode) {
      val displayedGateEntries = resolveDisplayedGateEntries(appWidgetId, summary, privacyMode, preparation)
      val gateContentCards = if (isGateEmpty) buildGateEmptyContentCards()
        else buildGateContentCards(summary, displayedGateEntries, privacyMode)
      val primaryGateCard = gateContentCards.firstOrNull()
      val displayedGatePreview = displayedGateEntries.firstOrNull()
      val displayedGateEntryId = displayedGatePreview?.entryId?.takeIf { it.isNotBlank() }
      val displayedGateEntryIsRead = displayedGatePreview?.isRead == true
      val displayedGateEntryIsActionable = displayedGatePreview?.let {
        isActionableOptimisticGatePreview(it, privacyMode)
      } == true
      // 空大门点击 = 进入项目（OPEN_WORKSPACE）；非空大门点击只提示用户使用已读/完成按钮。
      val rootPrimaryAction = if (isGateEmpty) WidgetPrimaryAction.OPEN_WORKSPACE
        else WidgetPrimaryAction.BLOCK_GATE_ACTIONS
      return WidgetRenderModel(
        modeLabel = context.getString(R.string.nanoflow_widget_gate_label),
        statusBadge = statusBadge,
        title = primaryGateCard?.title ?: context.getString(R.string.nanoflow_widget_gate_pending_detail),
        supportingLine = primaryGateCard?.subtitle,
        metricsLine = if (showCounts) metricsLine else null,
        statusLine = statusLine,
        primaryActionLabel = context.getString(
          if (isGateEmpty) R.string.nanoflow_widget_open_app else R.string.nanoflow_widget_open_gate,
        ),
        primaryAction = rootPrimaryAction,
        tone = WidgetVisualTone.GATE,
        dockCount = summary.dock.count,
        blackBoxCount = gateQueueCount,
        showStatCards = false,
        isGateMode = true,
        showGatePager = false,
        gatePageIndicator = null,
        canPageBackward = false,
        canPageForward = false,
        compact = compact,
        sizeTier = sizeTier,
        showSetup = false,
        showAuthRequired = false,
        showUntrusted = false,
        displayedGateEntryId = displayedGateEntryId,
        displayedGateEntryIsRead = displayedGateEntryIsRead,
        displayedGateEntryIsActionable = displayedGateEntryIsActionable,
        contentCards = gateContentCards,
        canChooseFocusSession = canChooseFocusSession,
        syncBadgeLabel = buildCompactSyncBadge(summary, appWidgetId),
      )
    }

    val focusTitle = summary.focus.title?.takeIf { summary.focus.valid }
    val canOpenFocusTask = hasFocusState && summary.focus.valid

    // 构建 C 位 1-4 卡片列表；主/副属性独立于前后顺序，privacy 模式下隐藏标题细节。
    val taskCards = buildTaskCards(summary, hasFocusState, privacyMode, focusTitle, canOpenFocusTask)
    // 专注模式的小组件永远以 C 位 #1 作为当前任务，不再保留独立的本地 tab 选中态。
    val selectedTaskIndex = 0
    val selectedCard = taskCards.firstOrNull()
    val syncBadgeLabel = buildCompactSyncBadge(summary, appWidgetId)
    val contentCards = buildTaskContentCards(taskCards).ifEmpty {
      listOf(
        WidgetContentCard(
          eyebrow = context.getString(
            if (hasFocusState || showIdleDockSelectionState) R.string.nanoflow_widget_focus_label
            else R.string.nanoflow_widget_gate_label,
          ),
          title = when {
            selectedCard != null -> selectedCard.title
            hasFocusState && privacyMode -> context.getString(R.string.nanoflow_widget_privacy_focus_title)
            hasFocusState && !focusTitle.isNullOrBlank() -> focusTitle
            hasFocusState && canOpenFocusTask -> context.getString(R.string.nanoflow_widget_focus_ready_title)
            hasFocusState -> context.getString(R.string.nanoflow_widget_unknown_task)
            showIdleDockSelectionState -> context.getString(R.string.nanoflow_widget_focus_idle_title)
            else -> context.getString(R.string.nanoflow_widget_gate_empty_title)
          },
          subtitle = when {
            selectedCard != null && !privacyMode -> selectedCard.projectTitle
            hasFocusState && (privacyMode || compact) -> null
            hasFocusState -> buildFocusSupportingLine(summary)
            showIdleDockSelectionState -> context.getString(R.string.nanoflow_widget_focus_idle_detail)
            else -> context.getString(R.string.nanoflow_widget_gate_empty_detail)
          },
        )
      )
    }

    return WidgetRenderModel(
      focusSessionId = summary.focus.focusSessionId.takeIf { hasFocusState },
      modeLabel = context.getString(
        if (hasFocusState || showIdleDockSelectionState) R.string.nanoflow_widget_focus_label
        else R.string.nanoflow_widget_gate_label,
      ),
      statusBadge = statusBadge,
      title = when {
        selectedCard != null -> selectedCard.title
        hasFocusState && privacyMode -> context.getString(R.string.nanoflow_widget_privacy_focus_title)
        hasFocusState && !focusTitle.isNullOrBlank() -> focusTitle
        hasFocusState && canOpenFocusTask -> context.getString(R.string.nanoflow_widget_focus_ready_title)
        hasFocusState -> context.getString(R.string.nanoflow_widget_unknown_task)
        showIdleDockSelectionState -> context.getString(R.string.nanoflow_widget_focus_idle_title)
        else -> context.getString(R.string.nanoflow_widget_gate_empty_title)
      },
      supportingLine = when {
        selectedCard != null && !privacyMode -> selectedCard.projectTitle
        hasFocusState && (privacyMode || compact) -> null
        hasFocusState -> buildFocusSupportingLine(summary)
        showIdleDockSelectionState -> context.getString(R.string.nanoflow_widget_focus_idle_detail)
        else -> context.getString(R.string.nanoflow_widget_gate_empty_detail)
      },
      metricsLine = if (showCounts) metricsLine else null,
      statusLine = statusLine,
      primaryActionLabel = context.getString(
        if (canOpenFocusTask) R.string.nanoflow_widget_open_task else R.string.nanoflow_widget_open_app,
      ),
      primaryAction = WidgetPrimaryAction.OPEN_WORKSPACE,
      tone = WidgetVisualTone.FOCUS,
      dockCount = summary.dock.count,
      blackBoxCount = summary.blackBox.pendingCount,
      showStatCards = false,
      isGateMode = false,
      showGatePager = false,
      gatePageIndicator = null,
      canPageBackward = false,
      canPageForward = false,
      compact = compact,
      sizeTier = sizeTier,
      showSetup = false,
      showAuthRequired = false,
      showUntrusted = false,
      tasks = taskCards,
      selectedTaskIndex = selectedTaskIndex,
      contentCards = contentCards,
      syncBadgeLabel = syncBadgeLabel,
      focusWaitMenuOpen = store.readFocusWaitMenuOpen(appWidgetId),
      canChooseFocusSession = canChooseFocusSession,
    )
  }

  /**
    * 聚合当前 C 位的 1-4 号槽位。
    * 优先使用服务端显式下发的 commandCenter.slots，避免再从 focus+dock 现场推导主/副属性。
    * 任务属性（主/副）独立于前后顺序，因此第一槽不一定是主任务。
   * 隐私模式下标题用占位符避免信息泄露。
   */
  private fun buildTaskCards(
    summary: WidgetSummaryResponse,
    hasFocusState: Boolean,
    privacyMode: Boolean,
    focusTitle: String?,
    canOpenFocusTask: Boolean,
  ): List<WidgetTaskCard> {
    if (!hasFocusState) return emptyList()
    val resolvedFocusTitle = when {
      privacyMode -> context.getString(R.string.nanoflow_widget_privacy_focus_title)
      !focusTitle.isNullOrBlank() -> focusTitle
      canOpenFocusTask -> context.getString(R.string.nanoflow_widget_focus_ready_title)
      else -> context.getString(R.string.nanoflow_widget_unknown_task)
    }

    return resolveVisibleCommandCenterTasks(summary).mapIndexedNotNull { index, task ->
      if (task.taskId.isNullOrBlank() && task.title.isNullOrBlank()) {
        return@mapIndexedNotNull null
      }
      WidgetTaskCard(
        taskId = task.taskId,
        title = when {
          privacyMode -> context.getString(R.string.nanoflow_widget_privacy_focus_title)
          index == 0 -> resolvedFocusTitle
          else -> task.title?.takeIf { it.isNotBlank() } ?: context.getString(R.string.nanoflow_widget_unknown_task)
        },
        projectTitle = if (privacyMode) null else task.projectTitle,
        estimatedMinutes = task.estimatedMinutes,
        waitMinutes = task.waitMinutes,
        waitEndAt = task.waitEndAt,
        waitExpired = task.waitExpired || isIsoAtOrBeforeNow(task.waitEndAt),
        isMain = task.isMain,
        valid = task.valid,
      )
    }
  }

  private fun buildTaskContentCards(taskCards: List<WidgetTaskCard>): List<WidgetContentCard> {
    return taskCards.mapIndexed { index, card ->
      WidgetContentCard(
        eyebrow = context.getString(R.string.nanoflow_widget_focus_slot_position, index + 1),
        title = card.title,
        subtitle = card.projectTitle,
        metaStart = context.getString(
          if (card.isMain) R.string.nanoflow_widget_focus_slot_main
          else R.string.nanoflow_widget_focus_slot_secondary,
        ),
        metaEnd = card.estimatedMinutes?.let {
          context.getString(R.string.nanoflow_widget_minutes_short, it)
        },
        interactionHint = context.getString(R.string.nanoflow_widget_focus_switch_hint),
      )
    }
  }

  private fun buildGateContentCards(
    summary: WidgetSummaryResponse,
    gateEntries: List<WidgetGatePreview>,
    privacyMode: Boolean,
  ): List<WidgetContentCard> {
    val gateQueueCount = resolveGateQueueCount(summary)
    // 极端兜底：pendingCount 仍有值，但 summary 没带出任何可回退 preview。
    // 继续保持非空大门，避免误判成空大门；正常路径会在 resolveRenderableGateEntries() 中
    // 先回退一条真实 preview，恢复日期与操作按钮。
    if (gateEntries.isEmpty() && gateQueueCount > 0) {
      return listOf(
        WidgetContentCard(
          eyebrow = context.getString(R.string.nanoflow_widget_gate_label),
          title = context.getString(R.string.nanoflow_widget_gate_pending_detail),
          subtitle = context.getString(R.string.nanoflow_widget_content_pending_count, gateQueueCount),
          interactionHint = context.getString(R.string.nanoflow_widget_gate_entry_hint),
        )
      )
    }
    return gateEntries.mapIndexed { index, preview ->
      WidgetContentCard(
        eyebrow = context.getString(
          R.string.nanoflow_widget_content_gate_position,
          index + 1,
          gateEntries.size,
        ),
        title = if (privacyMode) {
          context.getString(R.string.nanoflow_widget_privacy_gate_title, gateQueueCount)
        } else {
          preview.content?.trim()?.takeIf { it.isNotBlank() }
            ?: context.getString(R.string.nanoflow_widget_gate_pending_detail)
        },
        subtitle = preview.projectTitle?.takeIf { it.isNotBlank() },
        metaStart = buildCreatedDateLabel(preview.createdAt),
        metaEnd = buildGateReviewStateLabel(preview),
        interactionHint = context.getString(
          if (preview.isRead) R.string.nanoflow_widget_gate_repeat_hint
          else R.string.nanoflow_widget_gate_entry_hint,
        ),
      )
    }
  }

  /**
   * 空大门状态卡片（E 图）：🚪 + 暂无未完成任务 + 点击进入项目。
   * Factory 在渲染时会检查 `isGateEmptyState` 以切换图标为 nano_widget_icon_door 并隐藏创建/已读元信息。
   */
  private fun buildGateEmptyContentCards(): List<WidgetContentCard> {
    return listOf(
      WidgetContentCard(
        eyebrow = context.getString(R.string.nanoflow_widget_gate_label),
        title = context.getString(R.string.nanoflow_widget_gate_empty_title),
        subtitle = context.getString(R.string.nanoflow_widget_gate_empty_detail),
        interactionHint = context.getString(R.string.nanoflow_widget_gate_empty_hint),
        isGateEmptyState = true,
      )
    )
  }

  /** 紧凑版同步徽章：「刚刚」「N 分前」「较旧」。 */
  private suspend fun buildCompactSyncBadge(summary: WidgetSummaryResponse, appWidgetId: Int): String? {
    // 优先使用本地 wall-clock fetch 时间：这样即便服务端数据未变（cloudUpdatedAt 不变），
    // 用户点了刷新仍然能看到时间归零为「刚刚」，符合"刷新生效"的直觉。
    val localFetchedAtMs = runCatching { store.readSummaryUpdatedAt(appWidgetId) }.getOrNull()
    val instant = if (localFetchedAtMs != null && localFetchedAtMs > 0L) {
      Instant.ofEpochMilli(localFetchedAtMs)
    } else {
      val cloudUpdatedAt = summary.cloudUpdatedAt?.takeIf { it.isNotBlank() } ?: return null
      runCatching { Instant.parse(cloudUpdatedAt) }.getOrNull() ?: return null
    }
    val minutes = Duration.between(instant, Instant.now()).toMinutes().coerceAtLeast(0)
    return when {
      minutes <= 1 -> "刚刚"
      minutes < 60 -> "${minutes} 分前"
      minutes < 1440 -> "${minutes / 60} 小时前"
      else -> "较旧"
    }
  }

  private suspend fun resolveSizeBucket(
    appWidgetId: Int,
    preparation: NanoflowWidgetAuthoritativeRenderPreparation? = null,
    storedBucket: String? = null,
  ): String {
    val options = AppWidgetManager.getInstance(context).getAppWidgetOptions(appWidgetId)
    val sizeBucket = resolveNanoflowWidgetSizeBucket(options, storedBucket)
    if (sizeBucket != storedBucket) {
      if (preparation == null) store.persistSizeBucket(appWidgetId, sizeBucket)
      else preparation.sizeBucket = sizeBucket
    }
    return sizeBucket
  }

  internal suspend fun shiftGatePage(event: NanoflowWidgetReplayEvent): NanoflowWidgetGateNavigationCommit? {
    val summary = if (store.ownerRecoveryRequired(event.appWidgetId)) null else store.readSummary(event.appWidgetId)
    if (summary == null) return store.commitDurableGateNavigation(event, null)
    val entryIds = if (summary.focus.active == true) emptyList() else {
      resolveRenderableGateEntries(summary, store.isPrivacyModeEnabled())
        .mapNotNull { it.entryId?.takeIf(String::isNotBlank) }
    }
    return store.commitDurableGateNavigation(event, entryIds)
  }

  internal fun buildSetupSupportingLine(code: String?): String {
    return when (code) {
      "INSTANCE_CONTEXT_REQUIRED", "INSTANCE_CONTEXT_INVALID" -> context.getString(R.string.nanoflow_widget_setup_context_fixing)
      "INSTANCE_BINDING_MISMATCH" -> context.getString(R.string.nanoflow_widget_setup_instance_changed)
      else -> context.getString(R.string.nanoflow_widget_setup_detail)
    }
  }

  internal fun buildSetupStatusLine(summary: WidgetSummaryResponse): String {
    return when (summary.code) {
      "INSTANCE_CONTEXT_REQUIRED", "INSTANCE_CONTEXT_INVALID" -> context.getString(R.string.nanoflow_widget_syncing)
      "INSTANCE_BINDING_MISMATCH" -> context.getString(R.string.nanoflow_widget_target_changed)
      else -> context.getString(R.string.nanoflow_widget_setup_required)
    }
  }

  private fun buildStatusBadge(summary: WidgetSummaryResponse): String {
    return when {
      summary.code == "WIDGET_REFRESH_DISABLED" -> context.getString(R.string.nanoflow_widget_badge_paused)
      summary.sourceState == "cloud-pending-local-hint" -> context.getString(R.string.nanoflow_widget_badge_syncing)
      summary.sourceState == "cache-only" -> context.getString(R.string.nanoflow_widget_badge_cached)
      summary.freshnessState == "stale" || summary.freshnessState == "aging" -> context.getString(R.string.nanoflow_widget_badge_stale)
      else -> context.getString(R.string.nanoflow_widget_badge_ready)
    }
  }

  private fun buildFocusSupportingLine(summary: WidgetSummaryResponse): String? {
    val parts = mutableListOf<String>()

    summary.focus.projectTitle
      ?.takeIf { it.isNotBlank() }
      ?.let(parts::add)

    summary.focus.remainingMinutes
      ?.takeIf { summary.focus.valid }
      ?.let { parts.add(context.getString(R.string.nanoflow_widget_minutes_estimate, it)) }

    return parts.takeIf { it.isNotEmpty() }?.joinToString("  ·  ")
  }

  private fun buildCreatedDateLabel(value: String?): String? {
    val instant = runCatching { Instant.parse(value) }.getOrNull() ?: return null
    val label = shortDateFormatter.format(instant.atZone(ZoneId.systemDefault()))
    return context.getString(R.string.nanoflow_widget_gate_created, label)
  }

  private fun buildRelativeAgeLabel(value: String?): String? {
    val instant = runCatching { Instant.parse(value) }.getOrNull() ?: return null
    val minutes = Duration.between(instant, Instant.now()).toMinutes().coerceAtLeast(0)
    return when {
      minutes <= 1 -> context.getString(R.string.nanoflow_widget_recently)
      minutes < 60 -> context.getString(R.string.nanoflow_widget_relative_minutes, minutes)
      minutes < 1440 -> context.getString(R.string.nanoflow_widget_relative_hours, minutes / 60)
      else -> context.getString(R.string.nanoflow_widget_relative_days, minutes / 1440)
    }
  }

  private fun isIsoAtOrBeforeNow(value: String?): Boolean {
    val instant = runCatching { Instant.parse(value) }.getOrNull() ?: return false
    return !instant.isAfter(Instant.now())
  }

  private fun buildGateReviewStateLabel(preview: WidgetGatePreview): String {
    if (!preview.isRead) {
      return context.getString(R.string.nanoflow_widget_gate_review_pending)
    }
    val relative = buildRelativeAgeLabel(preview.updatedAt)
      ?: buildRelativeAgeLabel(preview.createdAt)
      ?: context.getString(R.string.nanoflow_widget_recently)
    return context.getString(R.string.nanoflow_widget_gate_review_read, relative)
  }

  private fun buildGateSupportingLine(preview: WidgetGatePreview): String {
    val parts = mutableListOf<String>()

    preview.projectTitle
      ?.takeIf { it.isNotBlank() }
      ?.let(parts::add)

    buildCreatedDateLabel(preview.createdAt)?.let(parts::add)
    buildGateReviewStateLabel(preview).let(parts::add)

    return parts.takeIf { it.isNotEmpty() }?.joinToString("  ·  ")
      ?: context.getString(R.string.nanoflow_widget_gate_pending_detail)
  }

  private fun buildMetricsLine(summary: WidgetSummaryResponse): String {
    return context.getString(
      R.string.nanoflow_widget_counts,
      summary.dock.count,
      resolveGateQueueCount(summary),
    )
  }

  private fun resolveGateQueueCount(summary: WidgetSummaryResponse): Int {
    return summary.blackBox.pendingCount.coerceAtLeast(0)
  }

  private fun resolveBlackBoxUnreadCount(summary: WidgetSummaryResponse): Int {
    val pendingCount = summary.blackBox.pendingCount.coerceAtLeast(0)
    val explicitUnreadCount = summary.blackBox.unreadCount
    if (explicitUnreadCount != null) {
      return explicitUnreadCount.coerceIn(0, pendingCount)
    }

    val previewUnreadCount = summary.blackBox.previews.count { !it.isRead }
    return previewUnreadCount.coerceAtMost(pendingCount)
  }

  private fun resolveRenderableGateEntries(
    summary: WidgetSummaryResponse,
    privacyMode: Boolean,
  ): List<WidgetGatePreview> {
    return resolveRenderableGateEntriesForBlackBox(summary.blackBox, privacyMode)
  }

  private fun preferRicherGatePreview(current: WidgetGatePreview, candidate: WidgetGatePreview): WidgetGatePreview {
    return if (gatePreviewRichness(candidate) >= gatePreviewRichness(current)) candidate else current
  }

  private fun gatePreviewRichness(preview: WidgetGatePreview): Int {
    var score = 0
    if (!preview.entryId.isNullOrBlank()) score += 8
    if (!preview.content.isNullOrBlank()) score += 4
    if (!preview.createdAt.isNullOrBlank()) score += 2
    if (!preview.projectTitle.isNullOrBlank()) score += 1
    return score
  }

  private fun isGateReadCoolingDown(preview: WidgetGatePreview): Boolean {
    if (!preview.isRead) {
      return false
    }

    val updatedAt = runCatching {
      Instant.parse(preview.updatedAt?.takeIf { it.isNotBlank() } ?: preview.createdAt ?: "")
    }.getOrNull()
    // 【2026-05-03 安全修复】若 updatedAt 和 createdAt 均无法解析（字段缺失或格式异常），
    // 旧实现 `return true` 会让该条目永久进入 cooling down，从大门视图中消失。
    // 修正：时间戳不可用时视为「已冷却」以外的兜底，允许条目继续展示，
    // 避免因服务端数据异常导致大门永远显示为空。
    if (updatedAt == null) return false
    val elapsedMs = Duration.between(updatedAt, Instant.now()).toMillis().coerceAtLeast(0)
    return elapsedMs < GATE_READ_REAPPEAR_COOLDOWN_MS
  }

  private fun isSameGatePreview(left: WidgetGatePreview, right: WidgetGatePreview): Boolean {
    val leftEntryId = left.entryId?.takeIf { it.isNotBlank() }
    val rightEntryId = right.entryId?.takeIf { it.isNotBlank() }
    if (leftEntryId != null && rightEntryId != null) {
      return leftEntryId == rightEntryId
    }

    return left.content == right.content
      && left.createdAt == right.createdAt
      && left.projectId == right.projectId
  }

  private suspend fun resolveDisplayedGateEntries(
    appWidgetId: Int,
    summary: WidgetSummaryResponse,
    privacyMode: Boolean,
    preparation: NanoflowWidgetAuthoritativeRenderPreparation? = null,
  ): List<WidgetGatePreview> {
    val gateEntries = resolveRenderableGateEntries(summary, privacyMode)
    if (gateEntries.isEmpty()) {
      return gateEntries
    }

    val selectedGateIndex = resolveGatePageIndex(appWidgetId, gateEntries, preparation)
    return if (selectedGateIndex <= 0) {
      gateEntries
    } else {
      gateEntries.drop(selectedGateIndex) + gateEntries.take(selectedGateIndex)
    }
  }

  private suspend fun resolveGatePageIndex(
    appWidgetId: Int,
    entries: List<WidgetGatePreview>,
    preparation: NanoflowWidgetAuthoritativeRenderPreparation? = null,
  ): Int {
    if (entries.isEmpty()) {
      if (preparation == null) {
        store.persistGatePageIndex(appWidgetId, 0)
        store.persistGateSelectedEntryId(appWidgetId, null)
      } else preparation.selectGate(0, null)
      return 0
    }

    val selectedEntryId = store.readGateSelectedEntryId(appWidgetId)?.takeIf { it.isNotBlank() }
    val storedIndex = store.readGatePageIndex(appWidgetId).coerceAtLeast(0)
    val normalizedIndex = selectedEntryId
      ?.let { entryId -> entries.indexOfFirst { it.entryId == entryId } }
      ?.takeIf { it >= 0 }
      ?: storedIndex.coerceIn(0, entries.lastIndex)
    if (normalizedIndex != storedIndex || entries[normalizedIndex].entryId != selectedEntryId) {
      if (preparation == null) {
        store.persistGatePageIndex(appWidgetId, normalizedIndex)
        store.persistGateSelectedEntryId(appWidgetId, entries[normalizedIndex].entryId)
      } else preparation.selectGate(normalizedIndex, entries[normalizedIndex].entryId)
    }
    return normalizedIndex
  }

  private fun buildPreviewTimeLabel(value: String?): String? {
    val instant = runCatching { Instant.parse(value) }.getOrNull() ?: return null
    return clockFormatter.format(instant.atZone(ZoneId.systemDefault()))
  }

  private fun buildFreshnessLabel(cloudUpdatedAt: String): String {
    val instant = runCatching { Instant.parse(cloudUpdatedAt) }.getOrNull()
      ?: return context.getString(R.string.nanoflow_widget_stale)
    val minutes = Duration.between(instant, Instant.now()).toMinutes().coerceAtLeast(0)
    return when {
      minutes <= 1 -> "刚刚同步"
      minutes <= 60 -> "$minutes 分钟前同步"
      else -> context.getString(R.string.nanoflow_widget_stale)
    }
  }

  private fun resolveSummaryLaunchUri(entryUrl: String?): Uri? {
    val rawEntryUrl = entryUrl?.trim()?.takeIf { it.isNotEmpty() } ?: return null
    val origin = Uri.parse(BuildConfig.NANOFLOW_WEB_ORIGIN)
    val resolved = when {
      rawEntryUrl.startsWith("./") -> "${BuildConfig.NANOFLOW_WEB_ORIGIN.removeSuffix("/")}/${rawEntryUrl.removePrefix("./")}"
      rawEntryUrl.startsWith("/#") -> "${BuildConfig.NANOFLOW_WEB_ORIGIN.removeSuffix("/")}$rawEntryUrl"
      rawEntryUrl.startsWith("#/") -> "${BuildConfig.NANOFLOW_WEB_ORIGIN.removeSuffix("/")}/$rawEntryUrl"
      else -> rawEntryUrl
    }
    val candidate = runCatching { Uri.parse(resolved) }.getOrNull() ?: return null
    if (candidate.scheme != origin.scheme || candidate.authority != origin.authority) {
      return null
    }

    val fragment = candidate.fragment ?: return null
    if (!fragment.substringBefore('?').startsWith("/projects")) {
      return null
    }

    return candidate
  }

  private suspend fun effectiveSummaryWithFocusHint(
    appWidgetId: Int,
    summary: WidgetSummaryResponse,
    preparation: NanoflowWidgetAuthoritativeRenderPreparation? = null,
  ): WidgetSummaryResponse {
    if (store.readFocusSelection(appWidgetId) != null) return summary
    val pendingHint = if (preparation == null) null else store.readPendingFocusActiveHintSnapshot(appWidgetId)
    val projection = resolveEffectiveSummaryWithFocusHint(
      appWidgetId,
      summary,
      suppliedHint = pendingHint,
      readFromStore = preparation == null,
    )
    if (projection.clearHint != null) {
      if (preparation == null) store.clearPendingFocusActiveHint(appWidgetId)
      else preparation.clearFocusHint = projection.clearHint
    }
    if (preparation == null) projection.publishReconciled?.invoke()
    return projection.summary
  }

  private suspend fun resolveEffectiveSummaryWithFocusHint(
    appWidgetId: Int,
    summary: WidgetSummaryResponse,
    suppliedHint: PendingFocusActiveHint? = null,
    readFromStore: Boolean = true,
    requestedSessionId: String? = null,
  ): NanoflowWidgetFocusProjection {
    val pendingHint = (if (readFromStore) store.readPendingFocusActiveHint(appWidgetId) else suppliedHint)
      ?: return NanoflowWidgetFocusProjection(summary)
    val hintAgeMs = System.currentTimeMillis() - pendingHint.issuedAtMs
    if (
      hintAgeMs > FOCUS_HINT_GRACE_MS ||
      summary.code in widgetContextResetCodes ||
      summary.code in bindingResetCodes
    ) {
      return NanoflowWidgetFocusProjection(summary, pendingHint)
    }

    if (
      !pendingHint.active && requestedSessionId == pendingHint.sessionId &&
      summary.reportsRequestedFocusSessionUnavailable()
    ) {
      return NanoflowWidgetFocusProjection(summary, pendingHint)
    }

    if (summary.supersedesFocusScope(pendingHint.sessionId)) {
      return NanoflowWidgetFocusProjection(summary)
    }

    val focusRevisionMicros = parseCloudUpdatedAtMicros(summary.focus.focusSessionUpdatedAt)
    if (
      summary.focus.focusSessionId == pendingHint.sessionId &&
      summary.focus.active == pendingHint.active &&
      focusRevisionMicros != null && focusRevisionMicros >= pendingHint.revisionMicros
    ) {
      return NanoflowWidgetFocusProjection(summary, pendingHint)
    }

    val hintedFocus = summary.focus.copy(
      active = pendingHint.active,
      valid = pendingHint.active,
    )

    return NanoflowWidgetFocusProjection(
      summary.copy(
        sourceState = "cloud-pending-local-hint",
        focus = hintedFocus,
        warnings = (summary.warnings + "focus-hint-pending").distinct(),
      ),
      publishReconciled = {
        NanoflowWidgetTelemetry.info(
          "widget_focus_hint_reconciled",
          mapOf(
            "appWidgetId" to appWidgetId,
            "hintActive" to pendingHint.active,
            "hintAgeMs" to hintAgeMs,
            "hintRevisionMicros" to pendingHint.revisionMicros,
            "summaryFocusActive" to summary.focus.active,
          ),
        )
      },
    )
  }

  private fun parseCloudUpdatedAtMicros(value: String?): Long? {
    val instant = runCatching { Instant.parse(value?.trim()?.takeIf { it.isNotEmpty() } ?: return null) }
      .getOrNull() ?: return null
    return runCatching {
      Math.addExact(Math.multiplyExact(instant.epochSecond, 1_000_000L), instant.nano / 1_000L)
    }.getOrNull()
  }

  private suspend fun resolvePendingFocusMutation(
    appWidgetId: Int,
    summary: WidgetSummaryResponse,
    cachedSummary: WidgetSummaryResponse?,
  ): NanoflowWidgetMutationProjection {
    val pendingMutation = store.readPendingFocusMutation(appWidgetId)
      ?: return NanoflowWidgetMutationProjection(summary)
    val mutationAgeMs = System.currentTimeMillis() - pendingMutation.issuedAtMs
    if (
      mutationAgeMs > FOCUS_MUTATION_GRACE_MS
      || summary.code in widgetContextResetCodes
      || summary.code in bindingResetCodes
      || cachedSummary == null
    ) {
      return NanoflowWidgetMutationProjection(summary, pendingMutation)
    }

    val cachedRevision = parseCloudUpdatedAtMicros(cachedSummary.focus.focusSessionUpdatedAt)
    val incomingRevision = parseCloudUpdatedAtMicros(summary.focus.focusSessionUpdatedAt)
    val comparableRevision = cachedRevision == null || (incomingRevision != null && incomingRevision >= cachedRevision)
    val isConfirmed = summary.sourceState == "cloud-confirmed" && summary.code == null
    if (
      summary.supersedesFocusScope(cachedSummary.focus.focusSessionId) ||
      (isConfirmed && comparableRevision && focusTaskSignature(summary) == focusTaskSignature(cachedSummary))
    ) {
      return NanoflowWidgetMutationProjection(summary, pendingMutation)
    }

    return NanoflowWidgetMutationProjection(
      summary.copy(
        sourceState = "cloud-pending-local-focus-mutation",
        focus = cachedSummary.focus,
        dock = cachedSummary.dock,
        commandCenter = cachedSummary.commandCenter,
        warnings = (summary.warnings + "focus-mutation-pending").distinct(),
      ),
      publishReconciled = {
        NanoflowWidgetTelemetry.info(
          "widget_focus_mutation_reconciled",
          mapOf(
            "appWidgetId" to appWidgetId,
            "action" to pendingMutation.action,
            "mutationAgeMs" to mutationAgeMs,
          ),
        )
      },
    )
  }

  private fun focusTaskSignature(summary: WidgetSummaryResponse): List<Triple<String, Boolean, Int?>> {
    return resolveVisibleCommandCenterTasks(summary).map { task ->
      val key = task.taskId?.takeIf { it.isNotBlank() }
        ?: task.title?.takeIf { it.isNotBlank() }
        ?: "position:${task.position}"
      Triple(key, task.isMain, task.waitMinutes)
    }
  }

  private fun buildStatusLine(summary: WidgetSummaryResponse): String {
    if (summary.degradedReasons.contains("soft-delete-target")) {
      return context.getString(R.string.nanoflow_widget_target_changed)
    }

    if (summary.code == "WIDGET_REFRESH_DISABLED") {
      return context.getString(R.string.nanoflow_widget_refresh_disabled)
    }

    if (summary.sourceState == "cloud-pending-local-hint" || summary.sourceState == "cloud-pending-local-focus-mutation") {
      return context.getString(R.string.nanoflow_widget_syncing)
    }

    if (summary.sourceState == "cache-only") {
      return context.getString(R.string.nanoflow_widget_cached)
    }

    if (summary.freshnessState == "stale" || summary.cloudUpdatedAt.isNullOrBlank()) {
      return context.getString(R.string.nanoflow_widget_stale)
    }

    return buildFreshnessLabel(summary.cloudUpdatedAt)
  }

  internal suspend fun shouldBootstrap(appWidgetId: Int): Boolean {
    // Corrupt or out-of-scope owner identity must route through buildBridgeContext so the
    // launcher receives the typed recovery exception instead of reusing a stale binding.
    if (store.ownerRecoveryRequired(appWidgetId)) return true
    val binding = store.readBinding() ?: return true
    if (isBindingExpired(binding)) {
      return true
    }

    val summary = store.readSummary(appWidgetId) ?: return true
    if (summary.code in bootstrapRequiredCodes) {
      return true
    }

    // A provisional summary can reflect ambiguous Focus data on a valid binding.
    // Refreshing the summary and repairing a binding have separate signals.
    return summary.trustState == "auth-required"
  }

  private fun resolveWidgetSupabaseUrl(): String =
    NanoflowWidgetEndpointPolicy.requireRequestOrigin(store.readRuntimeSupabaseUrl())

  private fun isBindingExpired(binding: StoredWidgetBinding): Boolean {
    val expiresAt = runCatching { Instant.parse(binding.expiresAt) }.getOrNull()
      ?: return true
    return !expiresAt.isAfter(Instant.now())
  }

  private suspend fun postJson(url: String, bearerToken: String, body: String): HttpResponse {
    val normalizedBearerToken = bearerToken.trim()
    require(normalizedBearerToken.isNotBlank()) { "Widget bearer token is required" }

    return withContext(Dispatchers.IO) {
      val connection = (URL(url).openConnection() as HttpURLConnection).apply {
        requestMethod = "POST"
        instanceFollowRedirects = false
        connectTimeout = 10_000
        readTimeout = 10_000
        doOutput = true
        useCaches = false
        defaultUseCaches = false
        setRequestProperty("Content-Type", "application/json")
        setRequestProperty("Authorization", "Bearer $normalizedBearerToken")
        setRequestProperty("Cache-Control", "no-store")
        setRequestProperty("Pragma", "no-cache")
        setRequestProperty("x-widget-platform", BuildConfig.NANOFLOW_WIDGET_PLATFORM)
        setRequestProperty("x-widget-client-version", BuildConfig.NANOFLOW_WIDGET_CLIENT_VERSION)
      }

      connection.outputStream.bufferedWriter().use { it.write(body) }
      val statusCode = connection.responseCode
      val bodyText = if (statusCode in 300..399) "" else readBody(connection)
      HttpResponse(statusCode = statusCode, body = bodyText)
    }
  }

  private fun readBody(connection: HttpURLConnection): String {
    val stream = if (connection.responseCode >= 400) connection.errorStream else connection.inputStream
    if (stream == null) return ""

    return BufferedReader(InputStreamReader(stream)).use { it.readText() }
  }

  internal fun resolveSelectedTaskEntryUrl(
    summary: WidgetSummaryResponse?,
    requestedTaskId: String?,
    requestedTaskIndex: Int,
  ): String? {
    val stableTaskId = requestedTaskId?.takeIf { it.isNotBlank() }
    if (summary == null) return stableTaskId?.let { buildWorkspaceEntryUrl() }
    val visibleTasks = resolveVisibleCommandCenterTasks(summary)
    val targetTask = stableTaskId?.let { id -> visibleTasks.firstOrNull { it.taskId == id } }
      ?: if (stableTaskId == null && requestedTaskIndex >= 0) visibleTasks.getOrNull(requestedTaskIndex) else null
    if (targetTask == null) return stableTaskId?.let { buildWorkspaceEntryUrl() }
    if (!targetTask.valid) return buildWorkspaceEntryUrl()
    val taskId = targetTask.taskId?.takeIf { it.isNotBlank() }
    val projectId = targetTask.projectId?.takeIf { it.isNotBlank() }
    return when {
      projectId != null && taskId != null -> buildTaskEntryUrl(projectId, taskId)
      projectId != null -> buildProjectEntryUrl(projectId)
      else -> buildWorkspaceEntryUrl()
    }
  }

  private fun resolveVisibleCommandCenterTasks(summary: WidgetSummaryResponse): List<VisibleCommandCenterTask> {
    val commandSlots = summary.commandCenter.slots
      .asSequence()
      .filter { !it.taskId.isNullOrBlank() || !it.title.isNullOrBlank() }
      .sortedBy { slot -> if (slot.position > 0) slot.position else Int.MAX_VALUE }
      .take(4)
      .map { slot ->
        VisibleCommandCenterTask(
          position = if (slot.position > 0) slot.position else 1,
          taskId = slot.taskId,
          projectId = slot.projectId,
          title = slot.title,
          projectTitle = slot.projectTitle,
          estimatedMinutes = slot.estimatedMinutes,
          waitMinutes = slot.waitMinutes,
          waitEndAt = slot.waitEndAt,
          waitExpired = slot.waitExpired || isIsoAtOrBeforeNow(slot.waitEndAt),
          isMain = slot.isMain,
          valid = slot.valid,
        )
      }
      .toList()
    if (commandSlots.isNotEmpty()) {
      return commandSlots
    }

    val legacyTasks = mutableListOf<VisibleCommandCenterTask>()
    val hasExplicitMain = summary.focus.isMaster == true || summary.dock.items.any { it.isMaster == true }
    val focusIsMain = summary.focus.isMaster ?: !hasExplicitMain
    if (!summary.focus.taskId.isNullOrBlank() || !summary.focus.title.isNullOrBlank()) {
      legacyTasks += VisibleCommandCenterTask(
        position = 1,
        taskId = summary.focus.taskId,
        projectId = summary.focus.projectId,
        title = summary.focus.title,
        projectTitle = summary.focus.projectTitle,
        estimatedMinutes = summary.focus.remainingMinutes,
        waitMinutes = null,
        waitEndAt = null,
        waitExpired = false,
        isMain = focusIsMain,
        valid = summary.focus.valid,
      )
    }
    for ((index, item) in summary.dock.items.withIndex()) {
      if (legacyTasks.size >= 4) break
      if (item.taskId.isNullOrBlank() && item.title.isNullOrBlank()) continue
      legacyTasks += VisibleCommandCenterTask(
        position = index + 2,
        taskId = item.taskId,
        projectId = item.projectId,
        title = item.title,
        projectTitle = item.projectTitle,
        estimatedMinutes = item.estimatedMinutes,
        waitMinutes = item.waitMinutes,
        waitEndAt = item.waitEndAt,
        waitExpired = item.waitExpired,
        isMain = item.isMaster == true,
        valid = item.valid,
      )
    }
    return legacyTasks
  }

  private fun patchSummaryWithVisibleCommandTasks(
    summary: WidgetSummaryResponse,
    reorderedTasks: List<VisibleCommandCenterTask>,
  ): WidgetSummaryResponse {
    val focusedTask = reorderedTasks.firstOrNull()
    val dockItems = reorderedTasks.drop(1).map { task ->
      WidgetDockItem(
        taskId = task.taskId,
        projectId = task.projectId,
        title = task.title,
        projectTitle = task.projectTitle,
        estimatedMinutes = task.estimatedMinutes,
        waitMinutes = task.waitMinutes,
        waitEndAt = task.waitEndAt,
        waitExpired = task.waitExpired,
        isMaster = task.isMain,
        valid = task.valid,
      )
    }
    val mainTaskId = if (reorderedTasks.isEmpty()) {
      null
    } else {
      reorderedTasks.firstOrNull { it.isMain }?.taskId
        ?: summary.commandCenter.mainTaskId?.takeIf { existingMain ->
          reorderedTasks.any { task -> task.taskId == existingMain }
        }
        ?: focusedTask?.taskId
    }
    val backupCount = maxOf(
      summary.commandCenter.backupCount.coerceAtLeast(0),
      (summary.dock.count - dockItems.size).coerceAtLeast(0),
    )

    return summary.copy(
      focus = summary.focus.copy(
        active = reorderedTasks.isNotEmpty(),
        taskId = focusedTask?.taskId,
        projectId = focusedTask?.projectId,
        projectTitle = focusedTask?.projectTitle,
        title = focusedTask?.title,
        remainingMinutes = focusedTask?.estimatedMinutes,
        isMaster = focusedTask?.isMain,
        valid = focusedTask?.valid ?: false,
      ),
      dock = summary.dock.copy(items = dockItems),
      commandCenter = summary.commandCenter.copy(
        slots = reorderedTasks.mapIndexed { index, task ->
          WidgetCommandCenterSlot(
            position = index + 1,
            taskId = task.taskId,
            projectId = task.projectId,
        title = task.title,
        projectTitle = task.projectTitle,
        estimatedMinutes = task.estimatedMinutes,
        waitMinutes = task.waitMinutes,
        waitEndAt = task.waitEndAt,
        waitExpired = task.waitExpired,
        focusStatus = if (index == 0) "focusing" else null,
        isMain = task.isMain,
        isFocused = index == 0,
        valid = task.valid,
          )
        },
        mainTaskId = mainTaskId,
        focusedTaskId = focusedTask?.taskId,
        backupCount = backupCount,
      ),
    )
  }

  private fun buildTaskEntryUrl(projectId: String, taskId: String): String {
    val encodedProjectId = Uri.encode(projectId)
    val encodedTaskId = Uri.encode(taskId)
    return "./#/projects/$encodedProjectId/task/$encodedTaskId?entry=widget&intent=open-workspace"
  }

  private fun buildProjectEntryUrl(projectId: String): String {
    val encodedProjectId = Uri.encode(projectId)
    return "./#/projects/$encodedProjectId?entry=widget&intent=open-workspace"
  }

  private fun buildWorkspaceEntryUrl(): String {
    return "./#/projects?entry=widget&intent=open-workspace"
  }

  internal companion object {
    @Volatile
    var focusRepositoryFactoryForTest: ((Context) -> NanoflowWidgetRepository)? = null

    fun forFocusMutation(context: Context): NanoflowWidgetRepository =
      focusRepositoryFactoryForTest?.invoke(context) ?: NanoflowWidgetRepository(context)
  }

  internal data class HttpResponse(
    val statusCode: Int,
    val body: String,
  )
}
