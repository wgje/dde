package app.nanoflow.host

internal fun NanoflowWidgetFocusMutationDelivery.toReplayDisposition(): NanoflowWidgetFocusReplayDisposition =
  when (this) {
    is NanoflowWidgetFocusMutationDelivery.NoPublication ->
      if (remoteConfirmed) NanoflowWidgetFocusReplayDisposition.CONFIRMED
      else NanoflowWidgetFocusReplayDisposition.RETRY
    is NanoflowWidgetFocusMutationDelivery.ToastOnly -> disposition
    is NanoflowWidgetFocusMutationDelivery.Refresh ->
      if (reason.endsWith("-retry")) NanoflowWidgetFocusReplayDisposition.RETRY
      else NanoflowWidgetFocusReplayDisposition.CONFIRMED
    is NanoflowWidgetFocusMutationDelivery.OpenApp -> NanoflowWidgetFocusReplayDisposition.REJECTED
  }
