package app.nanoflow.host

import androidx.datastore.preferences.core.edit
import androidx.datastore.preferences.core.longPreferencesKey
import java.util.concurrent.ConcurrentHashMap
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock

internal fun widgetAuthoritativePublicationEpochKey(id: Int) =
  longPreferencesKey("summary.$id.authoritativePublicationEpoch")
internal fun widgetRenderPublicationEpochKey(id: Int) =
  longPreferencesKey("summary.$id.renderPublicationEpoch")

internal object NanoflowWidgetPublicationFence {
  private val widgets = ConcurrentHashMap<Int, Mutex>()
  suspend fun <T> withWidgetLock(appWidgetId: Int, block: suspend () -> T): T =
    widgets.computeIfAbsent(appWidgetId) { Mutex() }.withLock { block() }
}

internal data class NanoflowWidgetRenderPublicationAnchor(
  val appWidgetId: Int,
  val binding: StoredWidgetBinding?,
  val bindingMirror: NanoflowWidgetBindingMirror?,
  val instanceId: String?,
  val ownerIdentity: String?,
  val ownerRecoveryStatus: String?,
  val authoritativeEpoch: Long,
  val renderEpoch: Long,
)

internal suspend fun NanoflowWidgetStore.beginRenderPublication(
  appWidgetId: Int,
): NanoflowWidgetRenderPublicationAnchor = NanoflowWidgetStore.bindingMutex.withLock {
  val binding = recoverBindingMirrorLocked(context.widgetDataStore.data.first())
  val snapshot = context.widgetDataStore.data.first()
  NanoflowWidgetRenderPublicationAnchor(
    appWidgetId = appWidgetId,
    binding = binding,
    bindingMirror = readBindingMirror(snapshot),
    instanceId = snapshot[instanceIdKey(appWidgetId)],
    ownerIdentity = snapshot[ownerIdentityKey(appWidgetId)],
    ownerRecoveryStatus = snapshot[ownerRecoveryStatusKey(appWidgetId)],
    authoritativeEpoch = snapshot[widgetAuthoritativePublicationEpochKey(appWidgetId)] ?: 0L,
    renderEpoch = snapshot[widgetRenderPublicationEpochKey(appWidgetId)] ?: 0L,
  )
}

internal suspend fun NanoflowWidgetStore.commitRenderPublication(
  anchor: NanoflowWidgetRenderPublicationAnchor,
  authoritativeTicket: NanoflowWidgetAuthoritativeRefreshTicket?,
  commitIfCurrent: ((() -> Unit) -> Boolean),
  newSignature: String,
  expectedLastSignature: String?,
  allowPartialUpdate: Boolean,
  publish: (Boolean) -> Unit,
): Boolean = NanoflowWidgetPublicationFence.withWidgetLock(anchor.appWidgetId) {
  NanoflowWidgetStore.bindingMutex.withLock {
    val binding = recoverBindingMirrorLocked(context.widgetDataStore.data.first())
    val snapshot = context.widgetDataStore.data.first()
    val mirror = readBindingMirror(snapshot)
    val authoritativeEpoch = snapshot[widgetAuthoritativePublicationEpochKey(anchor.appWidgetId)] ?: 0L
    val renderEpoch = snapshot[widgetRenderPublicationEpochKey(anchor.appWidgetId)] ?: 0L
    if (binding != anchor.binding || mirror != anchor.bindingMirror ||
      snapshot[instanceIdKey(anchor.appWidgetId)] != anchor.instanceId ||
      snapshot[ownerIdentityKey(anchor.appWidgetId)] != anchor.ownerIdentity ||
      snapshot[ownerRecoveryStatusKey(anchor.appWidgetId)] != anchor.ownerRecoveryStatus ||
      authoritativeEpoch != anchor.authoritativeEpoch) return@withLock false
    if (authoritativeTicket == null && renderEpoch != anchor.renderEpoch) return@withLock false
    if (authoritativeTicket != null) {
      val owner = binding?.let { NanoflowWidgetBindingIdentity(it.deviceId, it.bindingGeneration) }
      val mirrorEpoch = mirror?.epoch ?: return@withLock false
      if (authoritativeTicket.appWidgetId != anchor.appWidgetId ||
        authoritativeTicket.owner != owner ||
        authoritativeTicket.bindingEpoch != mirrorEpoch ||
        !authoritativeTicket.isCurrent()) return@withLock false
    }
    val currentLastSignature = snapshot[lastAppliedLayoutSignatureKey(anchor.appWidgetId)]
    val safePartialUpdate = expectedLastSignature != null &&
      currentLastSignature == expectedLastSignature &&
      shouldUsePartialWidgetUpdate(
        partialUpdate = allowPartialUpdate,
        forceFullUpdate = false,
        lastSignature = currentLastSignature,
        newSignature = newSignature,
      )
    var applied = false
    val accepted = if (authoritativeTicket == null) {
      applied = commitIfCurrent { publish(safePartialUpdate) }
      true
    } else {
      authoritativeTicket.commitIfCurrent { applied = commitIfCurrent { publish(safePartialUpdate) } }
    }
    if (!accepted || !applied) return@withLock false
    context.widgetDataStore.edit { prefs ->
      prefs[lastAppliedLayoutSignatureKey(anchor.appWidgetId)] = newSignature
      prefs[widgetRenderPublicationEpochKey(anchor.appWidgetId)] = renderEpoch + 1L
      if (authoritativeTicket != null) {
        prefs[widgetAuthoritativePublicationEpochKey(anchor.appWidgetId)] = authoritativeEpoch + 1L
      }
    }
    true
  }
}

internal fun shouldUsePartialWidgetUpdate(
  partialUpdate: Boolean,
  forceFullUpdate: Boolean,
  lastSignature: String?,
  newSignature: String,
): Boolean = partialUpdate && !forceFullUpdate && lastSignature == newSignature
