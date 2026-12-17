package app.nanoflow.host

import androidx.datastore.preferences.core.edit
import androidx.datastore.preferences.core.longPreferencesKey
import java.util.concurrent.ConcurrentHashMap
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext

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
  localTicketGuarded: Boolean = false,
  afterPublish: (() -> Unit)? = null,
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
    // Token-guarded local renders may overtake an earlier cache commit, but the
    // authoritativeEpoch check above still rejects them after a newer authoritative publication.
    if (authoritativeTicket == null && !localTicketGuarded && renderEpoch != anchor.renderEpoch) {
      return@withLock false
    }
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
    val nextRenderEpoch = renderEpoch + 1L
    val nextAuthoritativeEpoch = if (authoritativeTicket != null) authoritativeEpoch + 1L else authoritativeEpoch

    currentCoroutineContext().ensureActive()
    withContext(NonCancellable) {
      // Publish the intent epoch before leaving for the launcher so deferred renders cannot
      // overwrite this publication even if final signature persistence is interrupted.
      context.widgetDataStore.edit { prefs ->
        prefs[widgetRenderPublicationEpochKey(anchor.appWidgetId)] = nextRenderEpoch
        prefs.remove(lastAppliedLayoutSignatureKey(anchor.appWidgetId))
        if (authoritativeTicket != null) {
          prefs[widgetAuthoritativePublicationEpochKey(anchor.appWidgetId)] = nextAuthoritativeEpoch
        }
      }

      var afterPublishFailure: Throwable? = null
      val performPublish: (Boolean) -> Unit = { partial ->
        publish(partial)
        try {
          afterPublish?.invoke()
        } catch (error: Throwable) {
          afterPublishFailure = error
        }
      }
      var applied = false
      val accepted = if (authoritativeTicket == null) {
        applied = commitIfCurrent { performPublish(safePartialUpdate) }
        true
      } else {
        authoritativeTicket.commitIfCurrent {
          applied = commitIfCurrent { performPublish(safePartialUpdate) }
        }
      }

      if (!accepted || !applied) {
        context.widgetDataStore.edit { prefs ->
          if (prefs[widgetRenderPublicationEpochKey(anchor.appWidgetId)] == nextRenderEpoch) {
            prefs[widgetRenderPublicationEpochKey(anchor.appWidgetId)] = renderEpoch
            val signatureKey = lastAppliedLayoutSignatureKey(anchor.appWidgetId)
            currentLastSignature?.let { prefs[signatureKey] = it } ?: prefs.remove(signatureKey)
          }
          if (authoritativeTicket != null &&
            prefs[widgetAuthoritativePublicationEpochKey(anchor.appWidgetId)] == nextAuthoritativeEpoch) {
            prefs[widgetAuthoritativePublicationEpochKey(anchor.appWidgetId)] = authoritativeEpoch
          }
        }
        return@withContext false
      }

      context.widgetDataStore.edit { prefs ->
        prefs[lastAppliedLayoutSignatureKey(anchor.appWidgetId)] = newSignature
        prefs[widgetRenderPublicationEpochKey(anchor.appWidgetId)] = nextRenderEpoch
        if (authoritativeTicket != null) {
          prefs[widgetAuthoritativePublicationEpochKey(anchor.appWidgetId)] = nextAuthoritativeEpoch
        }
      }
      afterPublishFailure?.let { throw it }
      true
    }
  }
}

internal fun shouldUsePartialWidgetUpdate(
  partialUpdate: Boolean,
  forceFullUpdate: Boolean,
  lastSignature: String?,
  newSignature: String,
): Boolean = partialUpdate && !forceFullUpdate && lastSignature == newSignature
