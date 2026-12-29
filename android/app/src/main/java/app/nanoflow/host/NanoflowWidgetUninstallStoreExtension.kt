package app.nanoflow.host

import java.util.UUID
import kotlinx.coroutines.flow.first

internal fun NanoflowWidgetStore.persistUninstallCredential(
  operationId: String,
  credential: NanoflowWidgetUninstallCredential,
  vault: NanoflowWidgetUninstallVault,
) = vault.put(operationId, credential)

internal fun NanoflowWidgetStore.clearUninstallCredential(
  operationId: String,
  vault: NanoflowWidgetUninstallVault,
) = vault.clear(operationId)

internal suspend fun NanoflowWidgetStore.knownWidgetIds(): Set<Int> =
  context.widgetDataStore.data.first().asMap().keys.mapNotNull { key ->
    val name = key.name
    name.removePrefix("instance.").removeSuffix(".id").toIntOrNull()
      ?.takeIf { name.startsWith("instance.") && name.endsWith(".id") }
  }.toSet()

internal suspend fun NanoflowWidgetStore.readCommittedActivationId(
  appWidgetId: Int,
  expectedInstanceId: String,
  binding: StoredWidgetBinding,
  identity: WidgetDeviceIdentity,
): String? {
  if (binding.deviceId != identity.deviceId) return null
  val scope = NanoflowWidgetOwnerScope(identity.installationId, identity.deviceId, appWidgetId.toString())
  val state = context.widgetDataStore.data.first()[ownerIdentityKey(appWidgetId)]
    ?.let { NanoflowWidgetOwnerIdentity.decode(it, scope) } ?: return null
  return state.lastCommitted
    ?.takeIf { it.instanceId == expectedInstanceId && state.activeInstanceId == expectedInstanceId }
    ?.activationId
}

internal suspend fun NanoflowWidgetStore.readCurrentCommittedActivationId(
  appWidgetId: Int,
  expectedInstanceId: String,
  expectedDeviceId: String,
  expectedBindingGeneration: Int,
): String? {
  val binding = readBinding() ?: return null
  if (binding.deviceId != expectedDeviceId || binding.bindingGeneration != expectedBindingGeneration) return null
  val identity = runCatching { ensureDeviceIdentity() }.getOrNull() ?: return null
  return readCommittedActivationId(appWidgetId, expectedInstanceId, binding, identity)
}

/** Captures the exact active binding before local retirement clears the instance. */
internal suspend fun NanoflowWidgetStore.prepareUninstallForDeletion(
  appWidgetId: Int,
  vault: NanoflowWidgetUninstallVault,
): NanoflowWidgetUninstallPreparation {
  val binding = readBinding()
    ?: return NanoflowWidgetUninstallPreparation.LocalOnly("active-binding-unavailable")
  if (binding.bindingGeneration < 1) {
    return NanoflowWidgetUninstallPreparation.LocalOnly("binding-generation-unavailable")
  }
  val instanceId = readInstanceId(appWidgetId)?.trim()?.takeIf(String::isNotEmpty)
    ?: return NanoflowWidgetUninstallPreparation.LocalOnly("instance-unavailable")
  val sizeBucket = readSizeBucket(appWidgetId)?.trim()?.takeIf(String::isNotEmpty)
    ?: return NanoflowWidgetUninstallPreparation.LocalOnly("size-unavailable")
  val apiOrigin = uninstallApiOrigin() ?: return NanoflowWidgetUninstallPreparation.Blocked
  val identity = runCatching { ensureDeviceIdentity() }.getOrNull()
    ?: return NanoflowWidgetUninstallPreparation.Blocked
  if (identity.deviceId != binding.deviceId) return NanoflowWidgetUninstallPreparation.Blocked
  if (vault.readInstallationId() != identity.installationId) return NanoflowWidgetUninstallPreparation.Blocked
  val now = System.currentTimeMillis()
  val activationId = readCommittedActivationId(appWidgetId, instanceId, binding, identity)
  return NanoflowWidgetUninstallPreparation.Ready(
    NanoflowWidgetUninstallCapture(
      intent = NanoflowWidgetUninstallIntent(
        operationId = UUID.randomUUID().toString(),
        appWidgetId = appWidgetId,
        instanceId = instanceId,
        activationId = activationId,
        hostInstanceId = appWidgetId.toString(),
        sizeBucket = sizeBucket,
        deviceId = binding.deviceId,
        installationId = identity.installationId,
        bindingGeneration = binding.bindingGeneration,
        apiOrigin = apiOrigin,
        createdAtMs = now,
        updatedAtMs = now,
      ),
      credential = NanoflowWidgetUninstallCredential(
        widgetToken = binding.widgetToken,
        deviceSecret = identity.deviceSecret,
        apiOrigin = apiOrigin,
      ),
    ),
  )
}

/** Recovery-only credential re-capture; requires the exact unchanged device/generation/installation. */
internal suspend fun NanoflowWidgetStore.captureUninstallCredential(
  intent: NanoflowWidgetUninstallIntent,
  vault: NanoflowWidgetUninstallVault,
): NanoflowWidgetUninstallCredential? {
  val binding = readBinding() ?: return null
  if (binding.deviceId != intent.deviceId || binding.bindingGeneration != intent.bindingGeneration) return null
  val identity = runCatching { ensureDeviceIdentity() }.getOrNull() ?: return null
  if (identity.deviceId != intent.deviceId || identity.installationId != intent.installationId) return null
  if (vault.readInstallationId() != intent.installationId) return null
  if (uninstallApiOrigin() != intent.apiOrigin) return null
  return NanoflowWidgetUninstallCredential(binding.widgetToken, identity.deviceSecret, intent.apiOrigin)
}

/** Stored binding origin must resolve to the build-time pin; a foreign project blocks the capture. */
internal fun NanoflowWidgetStore.uninstallApiOrigin(): String? =
  NanoflowWidgetEndpointPolicy.resolvePinnedOrigin(readRuntimeSupabaseUrl(), BuildConfig.NANOFLOW_SUPABASE_URL)

/** Distinguishes a permanently unusable stored origin from a transient credential gap. */
internal fun NanoflowWidgetStore.uninstallOriginFailureCode(): String? {
  val storedOrigin = readRuntimeSupabaseUrl()
  if (storedOrigin.isNullOrBlank()) return "origin-unavailable"
  return if (NanoflowWidgetEndpointPolicy.resolvePinnedOrigin(storedOrigin, BuildConfig.NANOFLOW_SUPABASE_URL) == null) {
    "origin-mismatch"
  } else null
}

/** Settles a same-owner intent whose stored origin can never authenticate, without a request. */
internal suspend fun NanoflowWidgetStore.settleUninstallOriginFailure(
  intent: NanoflowWidgetUninstallIntent,
  outbox: NanoflowWidgetUninstallOutbox,
): Boolean {
  val failure = uninstallOriginFailureCode() ?: return false
  outbox.markTerminal(intent.operationId, failure)
  return true
}
