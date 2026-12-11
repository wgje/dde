package app.nanoflow.host

internal suspend fun NanoflowWidgetStore.seedWidgetBinding(
  payload: WidgetBootstrapPayload,
  acceptedPushToken: String?,
) {
  val hostWidgetId = payload.hostInstanceId.toInt()
  persistInstanceId(hostWidgetId, requireNotNull(payload.instanceId))
  val nonce = issueBootstrapNonce(hostWidgetId, acceptedPushToken)
  finalizeBootstrapPayload(payload.copy(bootstrapNonce = nonce), acceptedPushToken)
}
