package app.nanoflow.host

internal fun NanoflowWidgetAuthoritativeRefreshAttemptRegistry.invalidateWidgetBinding() {
  invalidateBinding()
  NanoflowWidgetFocusMutationProcessCoordinator.invalidateBinding()
}

/**
 * A deterministic remote rejection settles the durable action even if a concurrent refresh made
 * the old optimistic snapshot impossible to roll back. Retrying that identity can never succeed.
 */
internal fun resolveFocusMutationFailure(
  outcome: WidgetFocusRemoteOutcome,
  rollbackResult: WidgetOptimisticResult<Unit>,
  retryReason: String,
): NanoflowWidgetFocusMutationDelivery? = when {
  outcome == WidgetFocusRemoteOutcome.REJECTED ->
    NanoflowWidgetFocusMutationDelivery.ToastOnly(
      R.string.nanoflow_widget_focus_promote_failed_toast,
      NanoflowWidgetFocusReplayDisposition.REJECTED,
    )
  rollbackResult === WidgetOptimisticResult.RejectedStale -> null
  else -> NanoflowWidgetFocusMutationDelivery.Refresh(
    R.string.nanoflow_widget_focus_promote_failed_toast,
    retryReason,
  )
}
