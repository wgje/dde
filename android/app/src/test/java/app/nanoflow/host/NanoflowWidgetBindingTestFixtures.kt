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

/** The real build-time pin; tests must never substitute a fake project for a missing pin. */
internal fun testWidgetSupabaseUrl(): String =
  requireNotNull(NanoflowWidgetEndpointPolicy.normalizeHostedOrigin(BuildConfig.NANOFLOW_SUPABASE_URL)) {
    "Android widget unit tests require -Pnanoflow.supabaseUrl=<real hosted project>"
  }
