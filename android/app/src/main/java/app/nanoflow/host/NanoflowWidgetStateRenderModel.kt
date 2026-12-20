package app.nanoflow.host

import android.content.Context

internal fun buildWidgetStateRenderModel(
  context: Context,
  title: String,
  supportingLine: String?,
  statusLine: String,
  compact: Boolean,
  sizeTier: WidgetSizeTier,
  tone: WidgetVisualTone,
  statusBadge: String,
  showSetup: Boolean = false,
  showAuthRequired: Boolean = false,
  showUntrusted: Boolean = false,
): WidgetRenderModel = WidgetRenderModel(
  modeLabel = context.getString(R.string.nanoflow_widget_label),
  statusBadge = statusBadge,
  title = title,
  supportingLine = supportingLine,
  metricsLine = null,
  statusLine = statusLine,
  primaryActionLabel = context.getString(R.string.nanoflow_widget_open_app),
  primaryAction = WidgetPrimaryAction.OPEN_WORKSPACE,
  tone = tone,
  dockCount = 0,
  blackBoxCount = 0,
  showStatCards = false,
  isGateMode = false,
  showGatePager = false,
  gatePageIndicator = null,
  canPageBackward = false,
  canPageForward = false,
  compact = compact,
  sizeTier = sizeTier,
  showSetup = showSetup,
  showAuthRequired = showAuthRequired,
  showUntrusted = showUntrusted,
  contentCards = listOf(
    WidgetContentCard(
      eyebrow = context.getString(R.string.nanoflow_widget_label),
      title = title,
      subtitle = supportingLine ?: statusLine.takeIf { it != title },
    )
  ),
)
