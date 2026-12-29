package app.nanoflow.host

import androidx.datastore.preferences.core.MutablePreferences
import androidx.datastore.preferences.core.Preferences
import androidx.datastore.preferences.core.intPreferencesKey
import androidx.datastore.preferences.core.longPreferencesKey
import androidx.datastore.preferences.core.stringPreferencesKey
import kotlinx.serialization.json.Json

internal class NanoflowWidgetAuthoritativeStatePreferences(
  private val json: Json,
  private val cacheVersion: Int,
) {
  fun summaryJsonKey(id: Int) = stringPreferencesKey("summary.$id.json")
  fun summaryVersionKey(id: Int) = intPreferencesKey("summary.$id.cacheFormatVersion")
  fun summaryUpdatedKey(id: Int) = longPreferencesKey("summary.$id.updatedAt")
  private fun ownerDeviceKey(id: Int) = stringPreferencesKey("summary.$id.ownerDeviceId")
  private fun ownerGenerationKey(id: Int) = intPreferencesKey("summary.$id.ownerGeneration")
  private fun ownerEpochKey(id: Int) = longPreferencesKey("summary.$id.ownerEpoch")
  private val backoffKindKey = stringPreferencesKey("rateLimit.kind")
  private val backoffUntilKey = longPreferencesKey("rateLimit.backoffUntilMs")
  private val backoffDeviceKey = stringPreferencesKey("rateLimit.ownerDeviceId")
  private val backoffGenerationKey = intPreferencesKey("rateLimit.ownerGeneration")
  private val backoffEpochKey = longPreferencesKey("rateLimit.ownerEpoch")

  fun save(
    prefs: MutablePreferences,
    ticket: NanoflowWidgetAuthoritativeRefreshTicket,
    summary: WidgetSummaryResponse,
  ) {
    val durable = if (prefs[androidx.datastore.preferences.core.booleanPreferencesKey("settings.privacyMode")] == true) {
      stripSensitiveWidgetSummary(summary)
    } else summary
    val id = ticket.appWidgetId
    val waitMenuKey = focusWaitMenuOpenKey(id)
    if (prefs[waitMenuKey] == true) {
      val oldTarget = readAuthoritativeSummary(prefs, id, ticket.owner, ticket.bindingEpoch)?.waitMenuTarget()
      if (oldTarget == null || oldTarget != summary.waitMenuTarget()) prefs.remove(waitMenuKey)
    }
    prefs[summaryJsonKey(id)] = json.encodeToString(WidgetSummaryResponse.serializer(), durable)
    prefs[summaryVersionKey(id)] = cacheVersion
    prefs[summaryUpdatedKey(id)] = System.currentTimeMillis()
    prefs[ownerEpochKey(id)] = ticket.bindingEpoch
    if (ticket.owner == null) {
      prefs.remove(ownerDeviceKey(id))
      prefs.remove(ownerGenerationKey(id))
    } else {
      prefs[ownerDeviceKey(id)] = ticket.owner.deviceId
      prefs[ownerGenerationKey(id)] = ticket.owner.bindingGeneration
    }
  }

  fun ownerMatches(prefs: Preferences, id: Int, owner: NanoflowWidgetBindingIdentity?, epoch: Long): Boolean =
    prefs[ownerEpochKey(id)] == epoch && prefs[ownerDeviceKey(id)] == owner?.deviceId &&
      prefs[ownerGenerationKey(id)] == owner?.bindingGeneration

  fun removeOwner(prefs: MutablePreferences, id: Int) {
    prefs.remove(ownerDeviceKey(id))
    prefs.remove(ownerGenerationKey(id))
    prefs.remove(ownerEpochKey(id))
  }

  fun clearWidget(prefs: MutablePreferences, id: Int) {
    prefs.remove(summaryJsonKey(id))
    prefs.remove(summaryVersionKey(id))
    prefs.remove(summaryUpdatedKey(id))
    removeOwner(prefs, id)
  }

  fun clearBindingScopedState(prefs: MutablePreferences, id: Int) {
    prefs.remove(instanceIdKey(id))
    prefs.remove(awaitingRegistrationInstanceKey(id))
    prefs.clearWidgetFocusSelection(id)
    clearWidget(prefs, id)
    NanoflowWidgetFocusHintPreferences.remove(prefs, id)
    prefs.remove(pendingFocusMutationActionKey(id))
    prefs.remove(pendingFocusMutationIssuedAtKey(id))
    prefs.remove(ownerRecoveryStatusKey(id))
    prefs.remove(stringPreferencesKey("instance.bootstrapNonce.$id"))
    prefs.remove(longPreferencesKey("instance.bootstrapIssuedAt.$id"))
    prefs.remove(stringPreferencesKey("instance.bootstrapPushToken.$id"))
    prefs.remove(stringPreferencesKey("binding.refreshPending.$id"))
  }

  fun readAuthoritativeSummary(
    prefs: Preferences,
    id: Int,
    owner: NanoflowWidgetBindingIdentity?,
    epoch: Long,
  ): WidgetSummaryResponse? {
    val pending = owner?.let { pendingWidgetRegistrationSummary(prefs, id) }
    if (!ownerMatches(prefs, id, owner, epoch) || prefs[summaryVersionKey(id)] != cacheVersion) return pending
    val raw = prefs[summaryJsonKey(id)] ?: return pending
    val cached = runCatching { json.decodeFromString(WidgetSummaryResponse.serializer(), raw) }.getOrNull()
    return cached?.takeIf { it.requiresWidgetRegistration() } ?: pending ?: cached
  }

  fun clearMismatched(prefs: MutablePreferences, owner: NanoflowWidgetBindingIdentity?, epoch: Long) {
    prefs.asMap().keys.mapNotNull { it.name.removePrefix("summary.").removeSuffix(".json").toIntOrNull() }
      .distinct().forEach { id ->
        if (!ownerMatches(prefs, id, owner, epoch)) {
          prefs.remove(summaryJsonKey(id))
          prefs.remove(summaryVersionKey(id))
          prefs.remove(summaryUpdatedKey(id))
          removeOwner(prefs, id)
        }
      }
    if (!backoffMatches(prefs, owner, epoch)) clearBackoff(prefs)
  }

  fun persistBackoff(
    prefs: MutablePreferences,
    ticket: NanoflowWidgetAuthoritativeRefreshTicket,
    seconds: Int,
    kind: WidgetSummaryBackoff,
  ) {
    prefs[backoffKindKey] = kind.name
    prefs[backoffUntilKey] = System.currentTimeMillis() + seconds * 1000L
    prefs[backoffEpochKey] = ticket.bindingEpoch
    if (ticket.owner == null) {
      prefs.remove(backoffDeviceKey)
      prefs.remove(backoffGenerationKey)
    } else {
      prefs[backoffDeviceKey] = ticket.owner.deviceId
      prefs[backoffGenerationKey] = ticket.owner.bindingGeneration
    }
  }

  fun activeBackoff(prefs: Preferences, owner: NanoflowWidgetBindingIdentity?, epoch: Long): WidgetSummaryBackoff? {
    val until = prefs[backoffUntilKey] ?: return null
    if (until <= System.currentTimeMillis() || !backoffMatches(prefs, owner, epoch)) return null
    // Older builds stored only a deadline. Treat it as retryable until it expires.
    return if (prefs[backoffKindKey] == WidgetSummaryBackoff.REFRESH_DISABLED.name) {
      WidgetSummaryBackoff.REFRESH_DISABLED
    } else {
      WidgetSummaryBackoff.RATE_LIMITED
    }
  }

  fun clearExpiredBackoff(prefs: MutablePreferences, nowMs: Long = System.currentTimeMillis()) {
    val until = prefs[backoffUntilKey] ?: return
    if (until > nowMs) return
    clearBackoff(prefs)
  }

  fun clearBackoff(prefs: MutablePreferences) {
    prefs.remove(backoffUntilKey)
    prefs.remove(backoffKindKey)
    prefs.remove(backoffDeviceKey)
    prefs.remove(backoffGenerationKey)
    prefs.remove(backoffEpochKey)
  }

  fun applyRenderPreparation(
    prefs: MutablePreferences,
    id: Int,
    preparation: NanoflowWidgetAuthoritativeRenderPreparation,
    beforeFocusHintClear: () -> Unit,
  ) {
    preparation.sizeBucket?.let { prefs[stringPreferencesKey("instance.$id.sizeBucket")] = it }
    if (preparation.gateSelectionChanged) {
      prefs[intPreferencesKey("instance.$id.gatePageIndex")] = preparation.gatePageIndex
      val selectedKey = stringPreferencesKey("instance.$id.gateSelectedEntryId")
      preparation.gateSelectedEntryId?.let { prefs[selectedKey] = it } ?: prefs.remove(selectedKey)
    }
    val expected = preparation.clearFocusHint ?: return
    val current = NanoflowWidgetFocusHintPreferences.read(prefs, id)
    val hint = current?.hint
    if (current?.issuedAtMs != expected.issuedAtMs || hint?.eventId != expected.eventId ||
      hint.revisionMicros != expected.revisionMicros || hint.deviceId != expected.deviceId ||
      hint.bindingGeneration != expected.bindingGeneration
    ) return
    beforeFocusHintClear()
    NanoflowWidgetFocusHintPreferences.write(prefs, id, current.copy(projectable = false))
  }

  private fun backoffMatches(prefs: Preferences, owner: NanoflowWidgetBindingIdentity?, epoch: Long): Boolean =
    prefs[backoffEpochKey] == epoch && prefs[backoffDeviceKey] == owner?.deviceId &&
      prefs[backoffGenerationKey] == owner?.bindingGeneration
}
