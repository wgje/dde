package app.nanoflow.host

import android.content.Context
import android.net.Uri
import kotlinx.coroutines.CancellationException

internal fun emitBootstrapCallbackReceived(
  phase: String,
  appWidgetId: Int? = null,
  extraFields: Map<String, Any?> = emptyMap(),
) {
  val fields = buildMap<String, Any?> {
    put("phase", phase)
    appWidgetId?.let { put("appWidgetId", it) }
    putAll(extraFields)
  }
  NanoflowWidgetTelemetry.info("widget_bootstrap_callback_received", fields)
}

internal fun emitBootstrapCallbackAccepted(
  phase: String,
  appWidgetId: Int,
  extraFields: Map<String, Any?> = emptyMap(),
) {
  NanoflowWidgetTelemetry.info(
    "widget_bootstrap_callback_accepted",
    buildMap<String, Any?> {
      put("appWidgetId", appWidgetId)
      put("phase", phase)
      putAll(extraFields)
    },
  )
}

internal fun emitBootstrapCallbackRejected(
  phase: String,
  reason: String,
  appWidgetId: Int? = null,
  extraFields: Map<String, Any?> = emptyMap(),
) {
  NanoflowWidgetTelemetry.warn(
    "widget_bootstrap_callback_rejected",
    buildMap<String, Any?> {
      put("phase", phase)
      put("reason", reason)
      appWidgetId?.let { put("appWidgetId", it) }
      putAll(extraFields)
    },
  )
}

/** Returns null when the URI is not an owner-context payload, preserving legacy/register handling. */
internal suspend fun consumeOwnerContextBootstrapUri(
  context: Context,
  store: NanoflowWidgetStore,
  uri: Uri?,
  callbackPhase: String,
): NanoflowWidgetBootstrapConsumption? {
  val ownerPayload = NanoflowBootstrapContract.parseOwnerContextPayload(uri) ?: return null
  val id = ownerPayload.hostInstanceId.toIntOrNull()
  if (id == null) {
    emitBootstrapCallbackRejected(callbackPhase, "invalid-host-instance-id")
    return NanoflowWidgetBootstrapConsumption.rejected()
  }
  emitBootstrapCallbackReceived(
    callbackPhase,
    appWidgetId = id,
    extraFields = mapOf("hasServerInstanceId" to (ownerPayload.instanceId != null)),
  )
  if (!NanoflowWidgetReceiver.hasInstalledWidgets(context, id)) {
    emitBootstrapCallbackRejected(callbackPhase, "widget-not-installed", id)
    return NanoflowWidgetBootstrapConsumption.rejected()
  }
  val identity = store.ensureDeviceIdentity()
  if (ownerPayload.installationId != identity.installationId) {
    emitBootstrapCallbackRejected(callbackPhase, "installation-mismatch", id)
    return NanoflowWidgetBootstrapConsumption.rejected()
  }
  if (ownerPayload.deviceId != identity.deviceId) {
    emitBootstrapCallbackRejected(callbackPhase, "device-mismatch", id)
    return NanoflowWidgetBootstrapConsumption.rejected()
  }
  val selected = try {
    store.ownerBinding.select(
      ownerPayload, NanoflowWidgetOwnerScope(identity.installationId, identity.deviceId, id.toString()),
    )
  } catch (cancelled: CancellationException) {
    throw cancelled
  } catch (error: Throwable) {
    emitBootstrapCallbackRejected(callbackPhase, "owner-selection-failed", id)
    throw error
  }
  if (selected) {
    emitBootstrapCallbackAccepted(
      callbackPhase,
      id,
      mapOf(
        "ownerSelected" to true,
        "hasServerInstanceId" to (ownerPayload.instanceId != null),
      ),
    )
    return NanoflowWidgetBootstrapConsumption.ownerSelected(id)
  }
  if (store.ownerRecoveryRequired(id)) {
    emitBootstrapCallbackRejected(callbackPhase, "owner-recovery-required", id)
    return NanoflowWidgetBootstrapConsumption.ownerRecovery(id)
  }
  emitBootstrapCallbackRejected(callbackPhase, "owner-selection-rejected", id)
  return NanoflowWidgetBootstrapConsumption.rejected()
}
