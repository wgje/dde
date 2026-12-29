package app.nanoflow.host

import android.content.Context
import androidx.datastore.preferences.core.MutablePreferences
import androidx.datastore.preferences.core.Preferences
import androidx.datastore.preferences.core.edit
import androidx.datastore.preferences.core.longPreferencesKey
import androidx.datastore.preferences.core.stringPreferencesKey
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.Serializable
import kotlinx.serialization.decodeFromString
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import java.security.MessageDigest
import java.util.UUID

internal fun ownerIdentityKey(id: Int) = stringPreferencesKey("instance.$id.ownerIdentity")
internal val pendingBootstrapOwnerCommitKey = stringPreferencesKey("binding.mirror.bootstrapOwnerCommit")

internal fun MutablePreferences.stageBootstrapOwnerCommit(ownerCommit: NanoflowWidgetOwnerIdentityState?) {
  if (ownerCommit == null) remove(pendingBootstrapOwnerCommitKey)
  else this[pendingBootstrapOwnerCommitKey] = NanoflowWidgetOwnerIdentity.encode(ownerCommit)
}

internal fun recoverBootstrapOwnerCommit(
  raw: String,
  installationId: String,
  deviceId: String,
  hostId: Int,
  instanceId: String,
  nonce: String,
): NanoflowWidgetOwnerIdentityState? =
  NanoflowWidgetOwnerIdentity.decode(raw, NanoflowWidgetOwnerScope(installationId, deviceId, hostId.toString()))
    ?.takeIf { it.pending == null && it.activeInstanceId == instanceId && it.lastCommitted?.nonce == nonce }

internal fun requiresWidgetOwnerRecovery(
  snapshot: Preferences, widgetId: Int, installationId: String?, deviceId: String,
): Boolean {
  if (snapshot[ownerRecoveryStatusKey(widgetId)] != null) return true
  val raw = snapshot[ownerIdentityKey(widgetId)] ?: return false
  if (installationId.isNullOrBlank()) return true
  val scope = NanoflowWidgetOwnerScope(installationId, deviceId, widgetId.toString())
  return NanoflowWidgetOwnerIdentity.decode(raw, scope) == null
}

internal const val OWNER_RECOVERY_STATUS_REQUIRED = "required"
internal const val OWNER_RECOVERY_STATUS_IN_PROGRESS = "in-progress"
internal fun ownerRecoveryStatusKey(id: Int) =
  stringPreferencesKey("instance.$id.ownerIdentity.recoveryStatus")

// clearWidget only removes keys; cacheVersion is unused on that path.
private val recoverySummaryPreferences = NanoflowWidgetAuthoritativeStatePreferences(
  Json { ignoreUnknownKeys = true; explicitNulls = false },
  cacheVersion = 0,
)

internal suspend fun NanoflowWidgetStore.ownerRecoveryRequired(appWidgetId: Int): Boolean =
  ownerBinding.recoveryRequired(appWidgetId, ensureDeviceIdentity())

internal suspend fun NanoflowWidgetStore.ownerRecoveryEvidence(appWidgetId: Int): NanoflowWidgetOwnerRecoveryEvidence? =
  ownerBinding.recoveryEvidence(appWidgetId)

internal suspend fun NanoflowWidgetStore.beginOwnerRecoveryRebind(appWidgetId: Int): NanoflowWidgetOwnerIdentityState =
  ownerBinding.beginRecoveryRebind(appWidgetId, ensureDeviceIdentity(), readPendingPushToken())

internal const val PENDING_BOOTSTRAP_NONCE_PREFIX = "instance.bootstrapNonce."
internal const val PENDING_BOOTSTRAP_ISSUED_AT_PREFIX = "instance.bootstrapIssuedAt."
internal const val PENDING_BOOTSTRAP_PUSH_TOKEN_PREFIX = "instance.bootstrapPushToken."
internal fun pendingBootstrapNonceKey(id: Int) = "$PENDING_BOOTSTRAP_NONCE_PREFIX$id"
internal fun pendingBootstrapIssuedAtKey(id: Int) = "$PENDING_BOOTSTRAP_ISSUED_AT_PREFIX$id"
internal fun pendingBootstrapPushTokenKey(id: Int) = "$PENDING_BOOTSTRAP_PUSH_TOKEN_PREFIX$id"
internal fun ownerRecoveryEvidenceKey(id: Int) = stringPreferencesKey("instance.$id.ownerIdentity.recoveryEvidence")

@Serializable
internal data class NanoflowWidgetOwnerRecoveryEvidence(
  val version: Int = 1,
  val raw: String,
  val sha256: String,
  val recordedAtMs: Long,
  val scope: NanoflowWidgetOwnerScope,
  val reason: String,
)

internal sealed interface NanoflowWidgetOwnerPreparation {
  data class Ready(
    val state: NanoflowWidgetOwnerIdentityState,
    val requestedPushToken: String?,
  ) : NanoflowWidgetOwnerPreparation
  data class RecoveryRequired(val evidence: NanoflowWidgetOwnerRecoveryEvidence) : NanoflowWidgetOwnerPreparation
}

internal class NanoflowWidgetOwnerRecoveryRequiredException(
  val evidence: NanoflowWidgetOwnerRecoveryEvidence,
) : IllegalStateException("Widget owner identity requires explicit re-binding")

/**
 * Two-phase owner binding: the web reports the authenticated owner before register so a
 * different account never reuses the previous owner's instance UUID. Legacy callbacks without
 * a phase never touch this state. Pure store seam; no network or token handling lives here.
 */

internal fun commitOwnerIdentityForBootstrap(
  prefs: MutablePreferences,
  hostWidgetId: Int,
  ownerCommit: NanoflowWidgetOwnerIdentityState?,
) {
  if (ownerCommit == null) return
  prefs[ownerIdentityKey(hostWidgetId)] = NanoflowWidgetOwnerIdentity.encode(ownerCommit)
  prefs.remove(ownerRecoveryStatusKey(hostWidgetId))
}

internal class NanoflowWidgetOwnerBinding(
  private val context: Context,
  private val bindingMutex: Mutex,
) {
  private val recoveryJson = Json { ignoreUnknownKeys = false; isLenient = false; encodeDefaults = true }
  internal suspend fun prepare(
    appWidgetId: Int,
    identity: WidgetDeviceIdentity,
    requestedPushToken: String?,
    nowMs: Long = System.currentTimeMillis(),
  ): NanoflowWidgetOwnerPreparation = bindingMutex.withLock {
    val snapshot = context.widgetDataStore.data.first()
    val scope = NanoflowWidgetOwnerScope(identity.installationId, identity.deviceId, appWidgetId.toString())
    val recoveryStatus = snapshot[ownerRecoveryStatusKey(appWidgetId)]
    val raw = snapshot[ownerIdentityKey(appWidgetId)]
    if (recoveryStatus == OWNER_RECOVERY_STATUS_REQUIRED || (recoveryStatus != null && raw == null)) {
      val evidence = raw?.let { rawValue ->
        decodeRecoveryEvidence(snapshot[ownerRecoveryEvidenceKey(appWidgetId)])
          ?.takeIf { it.raw == rawValue && it.sha256 == sha256Hex(rawValue) }
      } ?: recoveryRequired(
        appWidgetId,
        raw.orEmpty(),
        scope,
        nowMs,
        if (raw == null) "owner-identity-missing" else "recovery-required",
      ).evidence
      return@withLock NanoflowWidgetOwnerPreparation.RecoveryRequired(evidence)
    }
    if (raw != null && NanoflowWidgetOwnerIdentity.decode(raw, scope) == null) {
      return@withLock recoveryRequired(appWidgetId, raw, scope, nowMs, "owner-identity-decode")
    }
    val state = if (raw == null) {
      NanoflowWidgetOwnerIdentity.initial(scope, snapshot[instanceIdKey(appWidgetId)])
    } else {
      checkNotNull(NanoflowWidgetOwnerIdentity.decode(raw, scope))
    }
    val normalizedPushToken = requestedPushToken?.trim()?.takeIf { it.isNotBlank() }
    val current = state.pending
    val storedPushToken = snapshot[stringPreferencesKey(pendingBootstrapPushTokenKey(appWidgetId))]
    val reusable = current != null && nowMs >= current.issuedAtMs && nowMs < current.expiresAtMs &&
      snapshot[stringPreferencesKey(pendingBootstrapNonceKey(appWidgetId))] == current.nonce &&
      snapshot[longPreferencesKey(pendingBootstrapIssuedAtKey(appWidgetId))] == current.issuedAtMs &&
      (current.stage == NanoflowWidgetOwnerStage.REGISTER_PENDING || storedPushToken == normalizedPushToken)
    // A late push token is still pending in secure preferences and can be maintained after registration.
    if (reusable) return@withLock NanoflowWidgetOwnerPreparation.Ready(state, storedPushToken)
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
    NanoflowWidgetOwnerPreparation.Ready(transition.state, normalizedPushToken)
  }

  /**
   * Owner-context callback: a known owner keeps its UUID, a new owner gets a fresh one.
   * The authenticated owner-context response carries the server's owner-scoped instance id;
   * it is adopted as the instance candidate and still cross-checked against local history.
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
    if (snapshot[ownerRecoveryStatusKey(id)] == OWNER_RECOVERY_STATUS_REQUIRED) return@withLock false
    val raw = snapshot[ownerIdentityKey(id)] ?: return@withLock false
    val state = NanoflowWidgetOwnerIdentity.decode(raw, expectedScope) ?: return@withLock false
    val storedNonce = snapshot[stringPreferencesKey(pendingBootstrapNonceKey(id))]
    val register = state.pending
    val selectedContext = state.lastSuperseded
    if (storedNonce != payload.bootstrapNonce) {
      // The same activity callback can be delivered again after owner selection was persisted.
      return@withLock register != null && selectedContext != null &&
        selectedContext.stage == NanoflowWidgetOwnerStage.OWNER_CONTEXT_PENDING &&
        selectedContext.nonce == payload.bootstrapNonce &&
        register.stage == NanoflowWidgetOwnerStage.REGISTER_PENDING && register.nonce == storedNonce &&
        register.issuedAtMs == selectedContext.issuedAtMs && register.expiresAtMs == selectedContext.expiresAtMs &&
        nowMs >= register.issuedAtMs && nowMs < register.expiresAtMs &&
        snapshot[longPreferencesKey(pendingBootstrapIssuedAtKey(id))] == register.issuedAtMs &&
        snapshot[instanceIdKey(id)] == register.instanceId && register.ownerUserId == payload.ownerUserId &&
        (payload.instanceId == null || payload.instanceId == register.instanceId)
    }
    val selected = NanoflowWidgetOwnerIdentity.selectOwner(
      state = state,
      contextNonce = payload.bootstrapNonce,
      ownerUserId = payload.ownerUserId,
      // The authenticated owner-context response is the server's owner-scoped host history;
      // adopting it keeps a returning owner on the original instance UUID instead of
      // minting a new one that register would reject as WIDGET_INSTANCE_IDENTITY_CONFLICT.
      serverInstanceId = payload.instanceId,
      finalNonce = UUID.randomUUID().toString(),
      nowMs = nowMs,
    )
    if (!selected.accepted) {
      if (selected.reason == "owner-instance-conflict" || selected.reason == "cross-owner-instance-conflict") {
        val rawSha256 = sha256Hex(raw)
        val existing = decodeRecoveryEvidence(snapshot[ownerRecoveryEvidenceKey(id)])
        val evidence = existing?.takeIf { it.raw == raw && it.sha256 == rawSha256 }
          ?: NanoflowWidgetOwnerRecoveryEvidence(
            raw = raw,
            sha256 = rawSha256,
            recordedAtMs = nowMs,
            scope = expectedScope,
            reason = selected.reason,
          )
        context.widgetDataStore.edit { prefs ->
          prefs[ownerRecoveryEvidenceKey(id)] = recoveryJson.encodeToString(evidence)
          prefs[ownerRecoveryStatusKey(id)] = OWNER_RECOVERY_STATUS_REQUIRED
          recoverySummaryPreferences.clearWidget(prefs, id)
        }
      }
      return@withLock false
    }
    val pending = checkNotNull(selected.state.pending)
    val instanceId = checkNotNull(pending.instanceId)
    val instanceChanged = snapshot[instanceIdKey(id)] != instanceId
    if (instanceChanged) NanoflowWidgetStore.authoritativeRefreshAttempts.invalidateWidget(id)
    context.widgetDataStore.edit { prefs ->
      prefs[ownerIdentityKey(id)] = NanoflowWidgetOwnerIdentity.encode(selected.state)
      prefs[instanceIdKey(id)] = instanceId
      if (instanceChanged) prefs[awaitingRegistrationInstanceKey(id)] = instanceId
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
    if (payload.bootstrapPhase == null) {
      val id = payload.hostInstanceId.toIntOrNull()
      check(id == null || snapshot[ownerRecoveryStatusKey(id)] == null) {
        "Widget owner recovery required"
      }
      return null
    }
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
    if (snapshot[ownerRecoveryStatusKey(id)] == OWNER_RECOVERY_STATUS_REQUIRED) return null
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
      activationId = payload.widgetActivationId,
    )
    return transition.state.takeIf { transition.accepted }
  }

  /** True while an instance is undecodable or has an unconfirmed/in-progress explicit recovery. */
  internal suspend fun recoveryRequired(appWidgetId: Int, identity: WidgetDeviceIdentity): Boolean =
    requiresWidgetOwnerRecovery(context.widgetDataStore.data.first(), appWidgetId, identity.installationId, identity.deviceId)

  internal suspend fun recoveryEvidence(appWidgetId: Int): NanoflowWidgetOwnerRecoveryEvidence? =
    decodeRecoveryEvidence(context.widgetDataStore.data.first()[ownerRecoveryEvidenceKey(appWidgetId)])

  /**
   * Explicit re-bind: archive the original raw bytes and install a fresh owner-context attempt in
   * one DataStore transaction, then read both back before reporting success. The old raw identity is
   * never deleted or re-interpreted; failed writes keep the previous identity, and failed readback
   * restores it while retaining any archived evidence.
   */
  internal suspend fun beginRecoveryRebind(
    appWidgetId: Int,
    identity: WidgetDeviceIdentity,
    requestedPushToken: String?,
    nowMs: Long = System.currentTimeMillis(),
  ): NanoflowWidgetOwnerIdentityState = bindingMutex.withLock {
    val snapshot = context.widgetDataStore.data.first()
    val scope = NanoflowWidgetOwnerScope(identity.installationId, identity.deviceId, appWidgetId.toString())
    val raw = snapshot[ownerIdentityKey(appWidgetId)]
      ?: throw IllegalStateException("Widget owner recovery requires original evidence")
    val recoveryStatus = snapshot[ownerRecoveryStatusKey(appWidgetId)]
    require(recoveryStatus == OWNER_RECOVERY_STATUS_REQUIRED ||
      NanoflowWidgetOwnerIdentity.decode(raw, scope) == null) {
      "Widget owner identity is still valid; refusing recovery re-bind"
    }
    val rawSha256 = sha256Hex(raw)
    val existingEvidence = decodeRecoveryEvidence(snapshot[ownerRecoveryEvidenceKey(appWidgetId)])
    val evidence = existingEvidence
      ?.takeIf { it.raw == raw && it.sha256 == rawSha256 }
      ?: NanoflowWidgetOwnerRecoveryEvidence(
        raw = raw,
        sha256 = rawSha256,
        recordedAtMs = nowMs,
        scope = scope,
        reason = "explicit-rebind",
      )
    val nonce = UUID.randomUUID().toString()
    val transition = NanoflowWidgetOwnerIdentity.begin(
      NanoflowWidgetOwnerIdentity.initial(scope, snapshot[instanceIdKey(appWidgetId)]),
      nonce,
      nowMs,
    )
    check(transition.accepted) { "Widget owner recovery attempt rejected: ${transition.reason}" }
    val normalizedPushToken = requestedPushToken?.trim()?.takeIf { it.isNotBlank() }
    val nonceKey = stringPreferencesKey(pendingBootstrapNonceKey(appWidgetId))
    val issuedAtKey = longPreferencesKey(pendingBootstrapIssuedAtKey(appWidgetId))
    val pushKey = stringPreferencesKey(pendingBootstrapPushTokenKey(appWidgetId))
    val previousNonce = snapshot[nonceKey]
    val previousIssuedAt = snapshot[issuedAtKey]
    val previousPushToken = snapshot[pushKey]
    val encodedEvidence = recoveryJson.encodeToString(evidence)
    val encodedState = NanoflowWidgetOwnerIdentity.encode(transition.state)
    val after = context.widgetDataStore.edit { prefs ->
      check(prefs[ownerIdentityKey(appWidgetId)] == raw) {
        "Widget owner recovery evidence changed before commit"
      }
      prefs[ownerRecoveryEvidenceKey(appWidgetId)] = encodedEvidence
      prefs[ownerIdentityKey(appWidgetId)] = encodedState
      prefs[ownerRecoveryStatusKey(appWidgetId)] = OWNER_RECOVERY_STATUS_IN_PROGRESS
      recoverySummaryPreferences.clearWidget(prefs, appWidgetId)
      prefs[nonceKey] = nonce
      prefs[issuedAtKey] = nowMs
      if (normalizedPushToken == null) prefs.remove(pushKey) else prefs[pushKey] = normalizedPushToken
    }
    val persistedEvidence = decodeRecoveryEvidence(after[ownerRecoveryEvidenceKey(appWidgetId)])
    val persistedState = NanoflowWidgetOwnerIdentity.decode(
      after[ownerIdentityKey(appWidgetId)] ?: "",
      scope,
    )
    val verified = persistedEvidence?.raw == raw &&
      persistedEvidence.sha256 == rawSha256 &&
      persistedState?.pending?.nonce == nonce &&
      after[nonceKey] == nonce &&
      after[ownerRecoveryStatusKey(appWidgetId)] == OWNER_RECOVERY_STATUS_IN_PROGRESS
    if (!verified) {
      // A post-commit verification failure must not strand the widget on an unverified new state.
      // Restore only if our exact write is still current; keep the archived evidence intact.
      context.widgetDataStore.edit { prefs ->
        if (prefs[ownerIdentityKey(appWidgetId)] == encodedState && prefs[nonceKey] == nonce) {
          prefs[ownerIdentityKey(appWidgetId)] = raw
          prefs[ownerRecoveryStatusKey(appWidgetId)] = OWNER_RECOVERY_STATUS_REQUIRED
          if (previousNonce == null) prefs.remove(nonceKey) else prefs[nonceKey] = previousNonce
          if (previousIssuedAt == null) prefs.remove(issuedAtKey) else prefs[issuedAtKey] = previousIssuedAt
          if (previousPushToken == null) prefs.remove(pushKey) else prefs[pushKey] = previousPushToken
        }
      }
      throw IllegalStateException("Widget owner recovery readback failed")
    }
    checkNotNull(persistedState)
  }

  private suspend fun recoveryRequired(
    appWidgetId: Int,
    raw: String,
    scope: NanoflowWidgetOwnerScope,
    nowMs: Long,
    reason: String,
  ): NanoflowWidgetOwnerPreparation.RecoveryRequired {
    val evidence = NanoflowWidgetOwnerRecoveryEvidence(
      raw = raw,
      sha256 = sha256Hex(raw),
      recordedAtMs = nowMs,
      scope = scope,
      reason = reason,
    )
    var effectiveEvidence = evidence
    try {
      context.widgetDataStore.edit { prefs ->
        val existing = decodeRecoveryEvidence(prefs[ownerRecoveryEvidenceKey(appWidgetId)])
        if (existing?.raw == raw && existing.sha256 == evidence.sha256) {
          effectiveEvidence = existing
        } else {
          prefs[ownerRecoveryEvidenceKey(appWidgetId)] = recoveryJson.encodeToString(evidence)
        }
        prefs[ownerRecoveryStatusKey(appWidgetId)] = OWNER_RECOVERY_STATUS_REQUIRED
        recoverySummaryPreferences.clearWidget(prefs, appWidgetId)
      }
    } catch (_: Exception) {
      // Fail closed with in-memory evidence; the stored raw identity is never modified.
      effectiveEvidence = evidence
    }
    return NanoflowWidgetOwnerPreparation.RecoveryRequired(effectiveEvidence)
  }

  private fun decodeRecoveryEvidence(raw: String?): NanoflowWidgetOwnerRecoveryEvidence? =
    raw?.let { runCatching { recoveryJson.decodeFromString<NanoflowWidgetOwnerRecoveryEvidence>(it) }.getOrNull() }
      ?.takeIf { it.version == 1 && it.sha256.length == 64 && it.sha256 == sha256Hex(it.raw) }

  private fun sha256Hex(value: String): String =
    MessageDigest.getInstance("SHA-256").digest(value.toByteArray(Charsets.UTF_8))
      .joinToString("") { "%02x".format(it) }
}
