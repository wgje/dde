package app.nanoflow.host

import android.content.Context
import androidx.work.Operation
import androidx.work.WorkManager

internal object NanoflowWidgetRefreshSchedulingCleanup {
  private const val LEGACY_GATE_COOLDOWN_PREFIX = "nanoflow-widget-gate-read-cooldown"
  private const val LEGACY_TWA_BURST_PREFIX = "nanoflow-widget-twa-session-burst"
  private const val LEGACY_TWA_BURST_COUNT = 6

  fun cancelLegacyPerWidgetSchedules(context: Context, widgetIds: IntArray): List<Operation> {
    val workManager = WorkManager.getInstance(context.applicationContext)
    val operations = ArrayList<Operation>()
    val targets = buildList {
      add("all")
      widgetIds.forEach { add(it.toString()) }
    }
    targets.forEach { target ->
      repeat(LEGACY_TWA_BURST_COUNT) { index ->
        operations += workManager.cancelUniqueWork("$LEGACY_TWA_BURST_PREFIX-$target-$index")
      }
    }
    widgetIds.forEach { widgetId ->
      operations += workManager.cancelUniqueWork("$LEGACY_GATE_COOLDOWN_PREFIX-$widgetId")
    }
    return operations
  }
}
