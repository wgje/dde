package app.nanoflow.host

import android.content.Context
import androidx.datastore.preferences.core.booleanPreferencesKey
import androidx.datastore.preferences.core.edit
import androidx.datastore.preferences.core.intPreferencesKey
import androidx.datastore.preferences.core.stringPreferencesKey
import androidx.datastore.preferences.preferencesDataStore
import java.io.IOException
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.sync.withLock

internal val Context.widgetDataStore by preferencesDataStore(name = "nanoflow_widget")
internal fun instanceIdKey(id: Int) = stringPreferencesKey("instance.$id.id")
internal fun sizeBucketKey(id: Int) = stringPreferencesKey("instance.$id.sizeBucket")
internal fun gatePageIndexKey(id: Int) = intPreferencesKey("instance.$id.gatePageIndex")
internal fun lastAppliedLayoutSignatureKey(id: Int) = stringPreferencesKey("instance.$id.lastAppliedLayoutSignature")
internal val internalBindingMirrorPhaseKey = stringPreferencesKey("binding.mirror.phase")
internal val internalBindingMirrorGenerationKey = intPreferencesKey("binding.mirror.generation")
internal data class NanoflowWidgetOptimisticSummarySnapshot(
  val summary: WidgetSummaryResponse,
  val ticket: NanoflowWidgetAuthoritativeRefreshTicket,
)

internal fun Iterable<NanoflowWidgetAuthoritativeRefreshTicket>.retainCurrentRefreshSuccessTickets(
  reportSuccess: (NanoflowWidgetAuthoritativeRefreshTicket) -> Unit,
): List<NanoflowWidgetAuthoritativeRefreshTicket> = filter { ticket ->
  ticket.commitIfCurrent { reportSuccess(ticket) }
}

internal suspend fun NanoflowWidgetStore.readFocusPickerScope(appWidgetId: Int): WidgetFocusPickerScope? =
  NanoflowWidgetStore.bindingMutex.withLock {
    readFocusPickerScopeLocked(appWidgetId)
  }

internal suspend fun NanoflowWidgetStore.readFocusSelection(appWidgetId: Int): WidgetFocusSelection? {
  val snapshot = context.widgetDataStore.data.first()
  val mirror = readBindingMirror(snapshot) ?: return null
  return readWidgetFocusSelection(snapshot, appWidgetId, mirror.epoch)
}

internal suspend fun NanoflowWidgetStore.readWorkspaceFocusSelection(appWidgetId: Int): String? =
  NanoflowWidgetStore.bindingMutex.withLock {
    val scope = readFocusPickerScopeLocked(appWidgetId) ?: return@withLock null
    val prefs = context.widgetDataStore.data.first()
    readWidgetFocusSelection(prefs, appWidgetId, scope.bindingEpoch)?.sessionId
  }

internal suspend fun NanoflowWidgetStore.focusFirstRefreshOrder(installed: IntArray): IntArray {
  if (installed.size < 2) return installed
  val snapshot = try {
    context.widgetDataStore.data.first()
  } catch (error: IOException) {
    NanoflowWidgetTelemetry.warn("widget_focus_refresh_order_unavailable", error = error)
    return installed
  }
  val mirror = readBindingMirror(snapshot) ?: return installed
  if (mirror.phase != NanoflowWidgetBindingMirrorPhase.ACTIVE || mirror.target == null) return installed
  val (selectedFocus, remaining) = installed.partition { appWidgetId ->
    snapshot[ownerRecoveryStatusKey(appWidgetId)] == null &&
      readWidgetFocusSelection(snapshot, appWidgetId, mirror.epoch)?.sessionId != null
  }
  return if (selectedFocus.isEmpty()) installed else (selectedFocus + remaining).toIntArray()
}

private suspend fun NanoflowWidgetStore.readFocusPickerScopeLocked(appWidgetId: Int): WidgetFocusPickerScope? {
  val binding = readBindingLocked() ?: return null
  val snapshot = context.widgetDataStore.data.first()
  if (snapshot[ownerRecoveryStatusKey(appWidgetId)] != null) return null
  val mirror = readBindingMirror(snapshot) ?: return null
  val owner = NanoflowWidgetBindingIdentity(binding.deviceId, binding.bindingGeneration)
  if (mirror.phase != NanoflowWidgetBindingMirrorPhase.ACTIVE || mirror.target != owner) return null
  if (!hasUsableFocusPickerSummary(snapshot, appWidgetId, mirror)) return null
  val instanceId = snapshot[instanceIdKey(appWidgetId)] ?: return null
  return WidgetFocusPickerScope(appWidgetId, binding, mirror.epoch, instanceId, snapshot[ownerIdentityKey(appWidgetId)])
}

internal enum class WidgetFocusPickerSelectionResult { SELECTED, UNAVAILABLE, REPLAY_UNCONFIRMED }

internal suspend fun NanoflowWidgetStore.saveFocusPickerSelection(
  scope: WidgetFocusPickerScope,
  sessionId: String,
): WidgetFocusPickerSelectionResult = NanoflowWidgetStore.bindingMutex.withLock {
    val id = scope.appWidgetId
    if (readFocusPickerScopeLocked(id) != scope) return@withLock WidgetFocusPickerSelectionResult.UNAVAILABLE
    val key = widgetFocusSelectionKey(id)
    val value = json.encodeToString(WidgetFocusSelection.serializer(), WidgetFocusSelection(scope.bindingEpoch, scope.instanceId, sessionId))
    val replayStore = NanoflowWidgetReplayStore(context)
    var result = WidgetFocusPickerSelectionResult.UNAVAILABLE
    context.widgetDataStore.edit { prefs ->
      if (prefs[key] == value) {
        result = WidgetFocusPickerSelectionResult.SELECTED
        return@edit
      }
      // Check the same DataStore snapshot that will commit the switch.
      if (prefs[pendingFocusMutationActionKey(id)] != null ||
        prefs[pendingFocusMutationIssuedAtKey(id)] != null ||
        replayStore.hasUnsettledFocusAction(prefs, scope)
      ) {
        result = WidgetFocusPickerSelectionResult.REPLAY_UNCONFIRMED
        return@edit
      }
      NanoflowWidgetStore.authoritativeRefreshAttempts.invalidateWidget(id)
      NanoflowWidgetStore.processFence.invalidateWidget(id)
      prefs[key] = value
      prefs.remove(focusWaitMenuOpenKey(id))
      result = WidgetFocusPickerSelectionResult.SELECTED
    }
    result
  }
internal suspend fun NanoflowWidgetStore.isFocusActionScopeCurrent(appWidgetId: Int, sessionId: String?): Boolean {
  if (sessionId.isNullOrBlank()) return false
  val focus = readSummaryForAuthoritativeRender(appWidgetId)?.focus
  return focus?.focusSessionId?.takeIf { focus.active == true && focus.valid } == sessionId
}
