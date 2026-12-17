package app.nanoflow.host

import androidx.datastore.preferences.core.MutablePreferences
import androidx.datastore.preferences.core.Preferences
import androidx.datastore.preferences.core.booleanPreferencesKey
import androidx.datastore.preferences.core.edit
import androidx.datastore.preferences.core.stringPreferencesKey
import kotlinx.coroutines.flow.first
import kotlinx.serialization.Serializable
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json

private val gateRecoveryJson = Json {
  ignoreUnknownKeys = true
  explicitNulls = false
}
private val gateRecoveryPrivacyModeKey = booleanPreferencesKey("settings.privacyMode")
private fun gateRollbackPreimageKey(id: Int, eventId: String) =
  stringPreferencesKey("instance.$id.gateRollback.$eventId")

@Serializable
internal data class NanoflowWidgetGateRollbackPreimage(
  val eventId: String,
  val ownerDeviceId: String,
  val bindingGeneration: Int,
  val appWidgetInstanceId: String?,
  val optimisticPublicationEpoch: Long,
  val previousSelectedEntryId: String?,
  val optimisticSelectedEntryId: String?,
  val previousSummaryJson: String,
  val optimisticSummaryJson: String,
)

internal enum class NanoflowWidgetGateVisualRecoveryKind {
  RESTORED,
  NEEDS_REVIEW,
  NOT_APPLIED,
}

internal data class NanoflowWidgetGateVisualRecovery(
  val kind: NanoflowWidgetGateVisualRecoveryKind,
  val ticket: NanoflowWidgetAuthoritativeRefreshTicket? = null,
)

internal const val WIDGET_GATE_REPLAY_REVIEW_CODE = "WIDGET_GATE_REPLAY_REVIEW_REQUIRED"

internal var gateRecoveryBeforeCommitForTest: (suspend () -> Unit)? = null

internal fun MutablePreferences.removeGateRollbackPreimages() {
  val preimageKeys = asMap().keys.filter { key ->
    key.name.startsWith("instance.") && key.name.contains(".gateRollback.")
  }
  preimageKeys.forEach { key ->
    @Suppress("UNCHECKED_CAST")
    remove(key as Preferences.Key<String>)
  }
}

internal suspend fun <Snapshot> NanoflowWidgetStore.commitOptimisticGateSummary(
  appWidgetId: Int,
  source: NanoflowWidgetOptimisticSummarySnapshot,
  summary: WidgetSummaryResponse,
  committed: Snapshot,
  event: NanoflowWidgetReplayEvent,
  previousSelectedEntryId: String?,
  optimisticSelectedEntryId: String?,
  localMutation: MutablePreferences.() -> Unit,
): WidgetOptimisticResult<Snapshot> =
  commitOptimisticSummary(appWidgetId, source, summary, committed) {
    localMutation()
    val privacyMode = this[gateRecoveryPrivacyModeKey] == true
    val durablePrevious = if (privacyMode) stripSensitiveWidgetSummary(source.summary) else source.summary
    val durableOptimistic = if (privacyMode) stripSensitiveWidgetSummary(summary) else summary
    val preimage = NanoflowWidgetGateRollbackPreimage(
      eventId = event.eventId,
      ownerDeviceId = event.ownerDeviceId,
      bindingGeneration = event.bindingGeneration,
      appWidgetInstanceId = event.appWidgetInstanceId,
      optimisticPublicationEpoch = this[widgetAuthoritativePublicationEpochKey(appWidgetId)] ?: 0L,
      previousSelectedEntryId = previousSelectedEntryId,
      optimisticSelectedEntryId = optimisticSelectedEntryId,
      previousSummaryJson = gateRecoveryJson.encodeToString(WidgetSummaryResponse.serializer(), durablePrevious),
      optimisticSummaryJson = gateRecoveryJson.encodeToString(WidgetSummaryResponse.serializer(), durableOptimistic),
    )
    this[gateRollbackPreimageKey(appWidgetId, event.eventId)] =
      gateRecoveryJson.encodeToString(NanoflowWidgetGateRollbackPreimage.serializer(), preimage)
  }

internal suspend fun NanoflowWidgetStore.clearGateRollbackPreimage(appWidgetId: Int, eventId: String) {
  context.widgetDataStore.edit { prefs ->
    prefs.remove(gateRollbackPreimageKey(appWidgetId, eventId))
  }
}

internal suspend fun NanoflowWidgetStore.recoverGateOptimisticVisual(
  appWidgetId: Int,
  event: NanoflowWidgetReplayEvent,
  terminalStatus: String,
): NanoflowWidgetGateVisualRecovery {
  if (event.appWidgetId != appWidgetId || event.appWidgetInstanceId.isNullOrBlank()) {
    return NanoflowWidgetGateVisualRecovery(NanoflowWidgetGateVisualRecoveryKind.NOT_APPLIED)
  }
  val key = gateRollbackPreimageKey(appWidgetId, event.eventId)
  val preSnapshot = context.widgetDataStore.data.first()
  val privacyMode = preSnapshot[gateRecoveryPrivacyModeKey] == true
  val preimageRaw = preSnapshot[key]
  val preimage = runCatching {
    preimageRaw?.let { raw ->
      gateRecoveryJson.decodeFromString(NanoflowWidgetGateRollbackPreimage.serializer(), raw)
    }
  }.getOrNull()?.takeIf {
    it.eventId == event.eventId &&
      it.ownerDeviceId == event.ownerDeviceId &&
      it.bindingGeneration == event.bindingGeneration &&
      it.appWidgetInstanceId == event.appWidgetInstanceId
  }
  val attempt = beginAuthoritativeRefresh(appWidgetId)
  val binding = attempt.binding ?: return NanoflowWidgetGateVisualRecovery(
    NanoflowWidgetGateVisualRecoveryKind.NOT_APPLIED,
  )
  if (binding.deviceId != event.ownerDeviceId || binding.bindingGeneration != event.bindingGeneration) {
    return NanoflowWidgetGateVisualRecovery(NanoflowWidgetGateVisualRecoveryKind.NOT_APPLIED)
  }
  if (readInstanceId(appWidgetId) != event.appWidgetInstanceId) {
    return NanoflowWidgetGateVisualRecovery(NanoflowWidgetGateVisualRecoveryKind.NOT_APPLIED)
  }
  gateRecoveryBeforeCommitForTest?.invoke()

  if (preimage == null) {
    val current = attempt.summary ?: return NanoflowWidgetGateVisualRecovery(
      NanoflowWidgetGateVisualRecoveryKind.NOT_APPLIED,
    )
    val review = withGateReplayReviewState(current)
    if (review == current) {
      return NanoflowWidgetGateVisualRecovery(NanoflowWidgetGateVisualRecoveryKind.NOT_APPLIED)
    }
    val ticket = commitAuthoritativeRefresh(
      attempt.ticket,
      NanoflowWidgetAuthoritativeRefreshCommit(summary = review),
      validateBeforeCommit = { prefs ->
        (prefs[gateRecoveryPrivacyModeKey] == true) == privacyMode &&
          prefs[key] == null &&
          prefs[instanceIdKey(appWidgetId)] == event.appWidgetInstanceId
      },
    ) {
      remove(key)
    } ?: return NanoflowWidgetGateVisualRecovery(NanoflowWidgetGateVisualRecoveryKind.NOT_APPLIED)
    return NanoflowWidgetGateVisualRecovery(
      NanoflowWidgetGateVisualRecoveryKind.NEEDS_REVIEW,
      ticket,
    )
  }

  val currentSummary = attempt.summary ?: return NanoflowWidgetGateVisualRecovery(
    NanoflowWidgetGateVisualRecoveryKind.NOT_APPLIED,
  )
  val currentAfterCommit = context.widgetDataStore.data.first()
  val currentEpoch = currentAfterCommit[widgetAuthoritativePublicationEpochKey(appWidgetId)] ?: 0L
  val currentSelectedEntryId = readGateSelectedEntryId(appWidgetId)
  val comparisonSummary = if (privacyMode) stripSensitiveWidgetSummary(currentSummary) else currentSummary
  val currentJson = gateRecoveryJson.encodeToString(WidgetSummaryResponse.serializer(), comparisonSummary)
  if (
    currentJson != preimage.optimisticSummaryJson ||
    currentEpoch != preimage.optimisticPublicationEpoch ||
    currentSelectedEntryId != preimage.optimisticSelectedEntryId
  ) {
    context.widgetDataStore.edit { prefs -> prefs.remove(key) }
    return NanoflowWidgetGateVisualRecovery(NanoflowWidgetGateVisualRecoveryKind.NOT_APPLIED)
  }
  val previous = runCatching {
    gateRecoveryJson.decodeFromString(WidgetSummaryResponse.serializer(), preimage.previousSummaryJson)
  }.getOrNull() ?: return NanoflowWidgetGateVisualRecovery(
    NanoflowWidgetGateVisualRecoveryKind.NOT_APPLIED,
  )
  val safePrevious = if (privacyMode) stripSensitiveWidgetSummary(previous) else previous
  val needsReview = terminalStatus == "needs-review"
  val restored = if (needsReview) withGateReplayReviewState(safePrevious) else safePrevious
  val selectedKey = gateSelectedEntryIdKey(appWidgetId)
  val ticket = commitAuthoritativeRefresh(
    attempt.ticket,
    NanoflowWidgetAuthoritativeRefreshCommit(summary = restored),
    validateBeforeCommit = { prefs ->
      preimageRaw != null && prefs[key] == preimageRaw &&
        (prefs[gateRecoveryPrivacyModeKey] == true) == privacyMode &&
        prefs[widgetAuthoritativePublicationEpochKey(appWidgetId)] == preimage.optimisticPublicationEpoch &&
        prefs[selectedKey] == preimage.optimisticSelectedEntryId &&
        prefs[instanceIdKey(appWidgetId)] == event.appWidgetInstanceId
    },
  ) {
    preimage.previousSelectedEntryId?.let { this[selectedKey] = it } ?: remove(selectedKey)
    remove(key)
  } ?: return NanoflowWidgetGateVisualRecovery(NanoflowWidgetGateVisualRecoveryKind.NOT_APPLIED)
  return NanoflowWidgetGateVisualRecovery(
    if (needsReview) NanoflowWidgetGateVisualRecoveryKind.NEEDS_REVIEW
    else NanoflowWidgetGateVisualRecoveryKind.RESTORED,
    ticket,
  )
}

private fun withGateReplayReviewState(summary: WidgetSummaryResponse): WidgetSummaryResponse {
  if (summary.trustState == "auth-required" || summary.trustState == "untrusted" ||
    summary.code == "WIDGET_BOOTSTRAP_REQUIRED" || summary.code == "WIDGET_REFRESH_DISABLED"
  ) return summary
  return summary.copy(
    sourceState = "cache-only",
    trustState = "provisional",
    code = WIDGET_GATE_REPLAY_REVIEW_CODE,
    degradedReasons = (summary.degradedReasons + "gate-replay-needs-review").distinct(),
  )
}