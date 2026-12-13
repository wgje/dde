package app.nanoflow.host

import kotlinx.serialization.Serializable

@Serializable
internal data class NanoflowWidgetUninstallCredential(
  val widgetToken: String,
  val deviceSecret: String,
  val apiOrigin: String,
)

internal data class NanoflowWidgetUninstallCapture(
  val intent: NanoflowWidgetUninstallIntent,
  val credential: NanoflowWidgetUninstallCredential,
)

internal sealed interface NanoflowWidgetUninstallPreparation {
  data class Ready(val capture: NanoflowWidgetUninstallCapture) : NanoflowWidgetUninstallPreparation
  data class LocalOnly(val reason: String) : NanoflowWidgetUninstallPreparation
  data object Blocked : NanoflowWidgetUninstallPreparation
}
