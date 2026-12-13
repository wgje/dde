package app.nanoflow.host

import android.content.Context
import androidx.datastore.preferences.core.Preferences
import androidx.datastore.preferences.core.edit
import androidx.datastore.preferences.core.longPreferencesKey
import androidx.datastore.preferences.core.stringPreferencesKey
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import java.util.UUID

internal fun ownerIdentityKey(id: Int) = stringPreferencesKey("instance.$id.ownerIdentity")

internal const val PENDING_BOOTSTRAP_NONCE_PREFIX = "instance.bootstrapNonce."
internal const val PENDING_BOOTSTRAP_ISSUED_AT_PREFIX = "instance.bootstrapIssuedAt."
internal const val PENDING_BOOTSTRAP_PUSH_TOKEN_PREFIX = "instance.bootstrapPushToken."
internal fun pendingBootstrapNonceKey(id: Int) = "$PENDING_BOOTSTRAP_NONCE_PREFIX$id"
internal fun pendingBootstrapIssuedAtKey(id: Int) = "$PENDING_BOOTSTRAP_ISSUED_AT_PREFIX$id"
internal fun pendingBootstrapPushTokenKey(id: Int) = "$PENDING_BOOTSTRAP_PUSH_TOKEN_PREFIX$id"

/**
 * Two-phase owner binding: the web reports the authenticated owner before register so a
 * different account never reuses the previous owner's instance UUID. Legacy callbacks without
 * a phase never touch this state. Pure store seam; no network or token handling lives here.
 */
internal class NanoflowWidgetOwnerBinding(
  private val context: Context,
  private val bindingMutex: Mutex,
) {
  internal suspend fun prepare(
    appWidgetId: Int,
    identity: WidgetDeviceIdentity,
    requestedPushToken: String?,
    nowMs: Long = System.currentTimeMillis(),
  ): NanoflowWidgetOwnerIdentityState = bindingMutex.withLock {
    val snapshot = context.widgetDataStore.data.first()
    val scope = NanoflowWidgetOwnerScope(identity.installationId, identity.deviceId, appWidgetId.toString())
    val raw = snapshot[ownerIdentityKey(appWidgetId)]
    val state = if (raw == null) {
      NanoflowWidgetOwnerIdentity.initial(scope, snapshot[instanceIdKey(appWidgetId)])
    } else {
      requireNotNull(NanoflowWidgetOwnerIdentity.decode(raw, scope)) { "Widget owner identity requires recovery" }
    }
    val normalizedPushToken = requestedPushToken?.trim()?.takeIf { it.isNotBlank() }
    val current = state.pending
    val reusable = current != null && nowMs >= current.issuedAtMs && nowMs < current.expiresAtMs &&
      snapshot[stringPreferencesKey(pendingBootstrapNonceKey(appWidgetId))] == current.nonce &&
      snapshot[stringPreferencesKey(pendingBootstrapPushTokenKey(appWidgetId))] == normalizedPushToken
    if (reusable) return@withLock state
    val nonce = UUID.randomUUID().toString()
    val transition = NanoflowWidgetOwnerIdentity.begin(state, nonce, nowMs)
    check(transition.accepted) { "Widget owner attempt rejected: ${transition.reason}" }
    context.widgetDataStore.edit { prefs ->
      prefs[ownerIdentityKey(appWidgetId)] = NanoflowWidgetOwnerIdentity.encode(transition.state)
      prefs[stringPreferencesKey(pendingBootstrapNonceKey(appWidgetId))] = nonce
      prefs[longPreferencesKey(pendingBootstrapIssuedAtKey(appWidgetId))] = nowMs
      val pushKey = stringPreferencesKey(pendingBootstrapPushTokenKey(appWidgetId))
      if (normalizedPushToken == null) prefs.remove(pushKey) else prefs[pushKey] = normalizedPushToken
    }
    transition.state
  }

  /**
   * Owner-context callback: a known owner keeps its UUID, a new owner gets a fresh one.
   * The context callback carries no server instance authority, so serverInstanceId is null.
   */
  internal suspend fun select(
    payload: WidgetOwnerContextPayload,
    expectedScope: NanoflowWidgetOwnerScope,
    nowMs: Long = System.currentTimeMillis(),
  ): Boolean = bindingMutex.withLock {
    val actualScope = NanoflowWidgetOwnerScope(payload.installationId, payload.deviceId, payload.hostInstanceId)
    if (expectedScope != actualScope) return@withLock false
    val id = payload.hostInstanceId.toIntOrNull() ?: return@withLock false
    val snapshot = context.widgetDataStore.data.first()
    val raw = snapshot[ownerIdentityKey(id)] ?: return@withLock false
    val state = NanoflowWidgetOwnerIdentity.decode(raw, expectedScope) ?: return@withLock false
    if (snapshot[stringPreferencesKey(pendingBootstrapNonceKey(id))] != payload.bootstrapNonce) return@withLock false
    val selected = NanoflowWidgetOwnerIdentity.selectOwner(
      state = state,
      contextNonce = payload.bootstrapNonce,
      ownerUserId = payload.ownerUserId,
      serverInstanceId = null,
      finalNonce = UUID.randomUUID().toString(),
      nowMs = nowMs,
    )
    if (!selected.accepted) return@withLock false
    val pending = checkNotNull(selected.state.pending)
    val instanceId = checkNotNull(pending.instanceId)
    context.widgetDataStore.edit { prefs ->
      prefs[ownerIdentityKey(id)] = NanoflowWidgetOwnerIdentity.encode(selected.state)
      prefs[instanceIdKey(id)] = instanceId
      prefs[stringPreferencesKey(pendingBootstrapNonceKey(id))] = pending.nonce
      prefs[longPreferencesKey(pendingBootstrapIssuedAtKey(id))] = pending.issuedAtMs
    }
    true
  }

  /** Register-phase guard used by Store finalization; legacy (phase-less) callbacks stay untouched. */
  internal fun commitForPayload(
    payload: WidgetBootstrapPayload,
    snapshot: Preferences,
    nowMs: Long = System.currentTimeMillis(),
  ): NanoflowWidgetOwnerIdentityState? {
    if (payload.bootstrapPhase == null) return null
    check(payload.bootstrapPhase == NanoflowBootstrapContract.PHASE_REGISTER) { "Widget owner phase rejected" }
    return checkNotNull(commit(payload, snapshot, nowMs)) { "Widget owner commit rejected" }
  }

  /** Register-phase callback only: commit the exact pending owner/instance pair or reject. */
  internal fun commit(
    payload: WidgetBootstrapPayload,
    snapshot: Preferences,
    nowMs: Long = System.currentTimeMillis(),
  ): NanoflowWidgetOwnerIdentityState? {
    val owner = payload.ownerUserId ?: return null
    val instance = payload.instanceId ?: return null
    val id = payload.hostInstanceId.toIntOrNull() ?: return null
    val scope = NanoflowWidgetOwnerScope(payload.installationId, payload.deviceId, payload.hostInstanceId)
    val raw = snapshot[ownerIdentityKey(id)] ?: return null
    val state = NanoflowWidgetOwnerIdentity.decode(raw, scope) ?: return null
    val transition = NanoflowWidgetOwnerIdentity.commit(
      state = state,
      scope = scope,
      nonce = payload.bootstrapNonce,
      ownerUserId = owner,
      instanceId = instance,
      nowMs = nowMs,
    )
    return transition.state.takeIf { transition.accepted }
  }
}
