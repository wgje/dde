package app.nanoflow.host

import kotlinx.serialization.Serializable
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import java.util.UUID

/** Identity hints select a UUID; they never authorize a binding or replace a token. */
@Serializable
internal data class NanoflowWidgetOwnerScope(
  val installationId: String,
  val deviceId: String,
  val hostInstanceId: String,
)

@Serializable
internal data class NanoflowWidgetOwnerInstance(
  val ownerUserId: String,
  val instanceId: String,
  val confirmed: Boolean = false,
)

@Serializable
internal enum class NanoflowWidgetOwnerStage { OWNER_CONTEXT_PENDING, REGISTER_PENDING }

@Serializable
internal data class NanoflowWidgetOwnerAttempt(
  val nonce: String,
  val issuedAtMs: Long,
  val expiresAtMs: Long,
  val stage: NanoflowWidgetOwnerStage,
  val ownerUserId: String? = null,
  val instanceId: String? = null,
  val activationId: String? = null,
)

@Serializable
internal data class NanoflowWidgetOwnerIdentityState(
  val version: Int = 1,
  val scope: NanoflowWidgetOwnerScope,
  val instances: List<NanoflowWidgetOwnerInstance> = emptyList(),
  val activeOwnerUserId: String? = null,
  val activeInstanceId: String? = null,
  val pending: NanoflowWidgetOwnerAttempt? = null,
  val lastCommitted: NanoflowWidgetOwnerAttempt? = null,
  val lastSuperseded: NanoflowWidgetOwnerAttempt? = null,
  // Evidence only. Never assign an unknown legacy UUID to a newly observed owner.
  val legacyInstanceId: String? = null,
)

internal data class NanoflowWidgetOwnerTransition(
  val accepted: Boolean,
  val state: NanoflowWidgetOwnerIdentityState,
  val reason: String,
)

internal object NanoflowWidgetOwnerIdentity {
  const val ATTEMPT_TTL_MS = 10 * 60 * 1000L
  private val uuid = Regex("^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$")
  private val json = Json { ignoreUnknownKeys = false; isLenient = false; encodeDefaults = true }

  fun decode(raw: String, expectedScope: NanoflowWidgetOwnerScope): NanoflowWidgetOwnerIdentityState? =
    runCatching { json.decodeFromString<NanoflowWidgetOwnerIdentityState>(raw) }.getOrNull()
      ?.takeIf { it.scope == expectedScope && valid(it) }

  fun encode(state: NanoflowWidgetOwnerIdentityState): String {
    require(valid(state)) { "Invalid widget owner identity state" }
    return json.encodeToString(state)
  }

  fun initial(scope: NanoflowWidgetOwnerScope, legacyInstanceId: String?): NanoflowWidgetOwnerIdentityState {
    require(validScope(scope)) { "Invalid widget owner identity scope" }
    return NanoflowWidgetOwnerIdentityState(scope = scope, legacyInstanceId = legacyInstanceId)
  }

  fun begin(state: NanoflowWidgetOwnerIdentityState, nonce: String, nowMs: Long): NanoflowWidgetOwnerTransition {
    if (!valid(state) || !uuid.matches(nonce) || nowMs < 0 || nowMs > Long.MAX_VALUE - ATTEMPT_TTL_MS) {
      return reject(state, "invalid-context-attempt")
    }
    val current = state.pending
    if (current?.nonce == nonce) {
      return if (live(current, nowMs)) accept(state, "attempt-reused") else reject(state, "attempt-expired")
    }
    if (state.lastCommitted?.nonce == nonce || state.lastSuperseded?.nonce == nonce) return reject(state, "nonce-replayed")
    return accept(state.copy(
      pending = NanoflowWidgetOwnerAttempt(nonce, nowMs, nowMs + ATTEMPT_TTL_MS,
        NanoflowWidgetOwnerStage.OWNER_CONTEXT_PENDING),
      lastSuperseded = current ?: state.lastSuperseded,
    ), "context-started")
  }

  fun selectOwner(
    state: NanoflowWidgetOwnerIdentityState,
    contextNonce: String,
    ownerUserId: String,
    serverInstanceId: String?,
    finalNonce: String,
    nowMs: Long,
    generateUuid: () -> String = { UUID.randomUUID().toString() },
  ): NanoflowWidgetOwnerTransition {
    if (!valid(state) || !uuid.matches(ownerUserId) || !uuid.matches(finalNonce)
      || (serverInstanceId != null && !uuid.matches(serverInstanceId))) return reject(state, "invalid-owner-context")
    val pending = state.pending ?: return reject(state, "no-pending-context")
    if (pending.stage != NanoflowWidgetOwnerStage.OWNER_CONTEXT_PENDING || pending.nonce != contextNonce) {
      return reject(state, "context-mismatch")
    }
    if (!live(pending, nowMs)) return reject(state, "attempt-expired")
    if (finalNonce == contextNonce || finalNonce == state.lastCommitted?.nonce || finalNonce == state.lastSuperseded?.nonce) {
      return reject(state, "nonce-replayed")
    }
    val known = state.instances.find { it.ownerUserId == ownerUserId }
    if (known != null && serverInstanceId != null && known.instanceId != serverInstanceId) {
      return reject(state, "owner-instance-conflict")
    }
    val selectedId = known?.instanceId ?: serverInstanceId ?: generateUuid()
    if (!uuid.matches(selectedId)) return reject(state, "invalid-client-uuid")
    if (state.instances.any { it.ownerUserId != ownerUserId && it.instanceId == selectedId }) {
      return reject(state, "cross-owner-instance-conflict")
    }
    val instances = if (known != null) state.instances else state.instances + NanoflowWidgetOwnerInstance(ownerUserId, selectedId)
    return accept(state.copy(
      instances = instances,
      pending = pending.copy(nonce = finalNonce, stage = NanoflowWidgetOwnerStage.REGISTER_PENDING,
        ownerUserId = ownerUserId, instanceId = selectedId),
      lastSuperseded = pending,
    ), "instance-selected")
  }

  /** Caller must first validate the authenticated register response and callback scope. */
  fun commit(
    state: NanoflowWidgetOwnerIdentityState,
    scope: NanoflowWidgetOwnerScope,
    nonce: String,
    ownerUserId: String,
    instanceId: String,
    nowMs: Long,
    activationId: String? = null,
  ): NanoflowWidgetOwnerTransition {
    if (!valid(state) || state.scope != scope) return reject(state, "scope-mismatch")
    val pending = state.pending ?: return reject(state, "no-pending-registration")
    if (pending.stage != NanoflowWidgetOwnerStage.REGISTER_PENDING || pending.nonce != nonce
      || pending.ownerUserId != ownerUserId || pending.instanceId != instanceId) return reject(state, "callback-mismatch")
    if (!live(pending, nowMs)) return reject(state, "attempt-expired")
    if (activationId != null && (!uuid.matches(activationId) || activationId != nonce)) {
      return reject(state, "activation-id-mismatch")
    }
    return accept(state.copy(
      instances = state.instances.map { if (it.ownerUserId == ownerUserId) it.copy(confirmed = true) else it },
      activeOwnerUserId = ownerUserId,
      activeInstanceId = instanceId,
      pending = null,
      lastCommitted = pending.copy(activationId = activationId),
    ), "binding-committed")
  }

  private fun live(attempt: NanoflowWidgetOwnerAttempt, nowMs: Long): Boolean =
    nowMs >= attempt.issuedAtMs && nowMs < attempt.expiresAtMs

  private fun validScope(scope: NanoflowWidgetOwnerScope): Boolean =
    uuid.matches(scope.installationId) && uuid.matches(scope.deviceId)
      && scope.hostInstanceId.toIntOrNull()?.let { it > 0 && it.toString() == scope.hostInstanceId } == true

  private fun validAttempt(attempt: NanoflowWidgetOwnerAttempt): Boolean =
    uuid.matches(attempt.nonce) && attempt.issuedAtMs >= 0 && attempt.expiresAtMs > attempt.issuedAtMs
      && attempt.expiresAtMs - attempt.issuedAtMs <= ATTEMPT_TTL_MS
      && (attempt.activationId == null || uuid.matches(attempt.activationId))
      && when (attempt.stage) {
        NanoflowWidgetOwnerStage.OWNER_CONTEXT_PENDING -> attempt.ownerUserId == null && attempt.instanceId == null
        NanoflowWidgetOwnerStage.REGISTER_PENDING -> attempt.ownerUserId?.let(uuid::matches) == true
          && attempt.instanceId?.let(uuid::matches) == true
      }

  private fun valid(state: NanoflowWidgetOwnerIdentityState): Boolean {
    if (state.version != 1 || !validScope(state.scope)) return false
    if (state.instances.any { !uuid.matches(it.ownerUserId) || !uuid.matches(it.instanceId) }) return false
    if (state.instances.map { it.ownerUserId }.toSet().size != state.instances.size
      || state.instances.map { it.instanceId }.toSet().size != state.instances.size) return false
    if ((state.activeOwnerUserId == null) != (state.activeInstanceId == null)) return false
    if (state.activeOwnerUserId != null && state.instances.none {
      it.ownerUserId == state.activeOwnerUserId && it.instanceId == state.activeInstanceId && it.confirmed
    }) return false
    for (attempt in listOfNotNull(state.pending, state.lastCommitted, state.lastSuperseded)) {
      if (!validAttempt(attempt)) return false
      if (attempt.stage == NanoflowWidgetOwnerStage.REGISTER_PENDING && state.instances.none {
        it.ownerUserId == attempt.ownerUserId && it.instanceId == attempt.instanceId
      }) return false
    }
    if (state.pending?.activationId != null || state.lastSuperseded?.activationId != null) return false
    val committed = state.lastCommitted
    if (committed?.activationId != null && committed.activationId != committed.nonce) return false
    return state.lastCommitted == null || (state.lastCommitted.stage == NanoflowWidgetOwnerStage.REGISTER_PENDING
      && state.lastCommitted.ownerUserId == state.activeOwnerUserId
      && state.lastCommitted.instanceId == state.activeInstanceId)
  }

  private fun reject(state: NanoflowWidgetOwnerIdentityState, reason: String) = NanoflowWidgetOwnerTransition(false, state, reason)
  private fun accept(state: NanoflowWidgetOwnerIdentityState, reason: String) = NanoflowWidgetOwnerTransition(true, state, reason)
}
