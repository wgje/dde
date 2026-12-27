package app.nanoflow.host

internal fun NanoflowWidgetFocusMutationDelivery.toReplayDisposition(): NanoflowWidgetFocusReplayDisposition =
  when (this) {
    is NanoflowWidgetFocusMutationDelivery.NoPublication ->
      if (remoteConfirmed) NanoflowWidgetFocusReplayDisposition.CONFIRMED
      else NanoflowWidgetFocusReplayDisposition.RETRY
    is NanoflowWidgetFocusMutationDelivery.ToastOnly -> disposition
    is NanoflowWidgetFocusMutationDelivery.Refresh ->
      when {
        reason.endsWith("-retry") -> NanoflowWidgetFocusReplayDisposition.RETRY
        reason.endsWith("-rejected") -> NanoflowWidgetFocusReplayDisposition.REJECTED
        else -> NanoflowWidgetFocusReplayDisposition.CONFIRMED
      }
    is NanoflowWidgetFocusMutationDelivery.OpenApp -> NanoflowWidgetFocusReplayDisposition.REJECTED
  }
