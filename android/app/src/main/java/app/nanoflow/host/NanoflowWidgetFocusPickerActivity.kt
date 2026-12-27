package app.nanoflow.host

import android.app.AlertDialog
import android.app.PendingIntent
import android.appwidget.AppWidgetManager
import android.content.Context
import android.content.Intent
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.lifecycle.lifecycleScope
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.time.format.FormatStyle
import kotlinx.coroutines.launch

class NanoflowWidgetFocusPickerActivity : ComponentActivity() {
  private val repository by lazy { NanoflowWidgetRepository(applicationContext) }
  private val formatter = DateTimeFormatter.ofLocalizedDateTime(FormatStyle.MEDIUM).withZone(ZoneId.systemDefault())
  private var dialog: AlertDialog? = null

  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)
    val id = intent.getIntExtra(NanoflowWidgetReceiver.EXTRA_APP_WIDGET_ID, AppWidgetManager.INVALID_APPWIDGET_ID)
    if (!NanoflowWidgetReceiver.hasInstalledWidgets(this, id)) {
      finish()
      return
    }
    loadPage(id)
  }

  private fun loadPage(id: Int, after: String? = null, expectedScope: WidgetFocusPickerScope? = null) {
    showDialog(builder().setMessage(R.string.nanoflow_widget_focus_sessions_loading))
    lifecycleScope.launch {
      val page = repository.readFocusSessionPage(id, after)
      if (isFinishing || isDestroyed) return@launch
      if (page == null || (expectedScope != null && page.scope != expectedScope)) {
        showFailure()
        return@launch
      }
      if (page.sessions.isEmpty()) {
        showDialog(builder().setMessage(R.string.nanoflow_widget_focus_sessions_empty))
        return@launch
      }
      val labels = page.sessions.map { formatter.format(Instant.parse(it.startedAt)) }.toTypedArray()
      val picker = builder().setItems(labels) { _, index -> select(id, page, page.sessions[index].id) }
      page.nextAfter?.let { cursor ->
        picker.setPositiveButton(R.string.nanoflow_widget_focus_sessions_next) { _, _ -> loadPage(id, cursor, page.scope) }
      }
      showDialog(picker)
    }
  }

  private fun select(id: Int, page: WidgetScopedFocusSessionPage, sessionId: String) {
    lifecycleScope.launch {
      if (!NanoflowWidgetReceiver.hasInstalledWidgets(applicationContext, id)) {
        if (!isFinishing && !isDestroyed) showFailure()
        return@launch
      }
      val result = repository.selectFocusSession(page, sessionId)
      if (isFinishing || isDestroyed) return@launch
      when (result) {
        WidgetFocusPickerSelectionResult.SELECTED -> {
          NanoflowWidgetRefreshHandoffProcessCoordinator.submit(
            context = applicationContext,
            reason = "widget-focus-selection",
            appWidgetId = id,
            finish = {},
          )
          finish()
        }
        WidgetFocusPickerSelectionResult.REPLAY_UNCONFIRMED ->
          showDialog(builder().setMessage(R.string.nanoflow_widget_focus_selection_operation_unconfirmed))
        WidgetFocusPickerSelectionResult.UNAVAILABLE -> showFailure()
      }
    }
  }

  private fun builder(): AlertDialog.Builder = AlertDialog.Builder(this)
    .setTitle(R.string.nanoflow_widget_choose_focus_session)
    .setNegativeButton(android.R.string.cancel) { _, _ -> finish() }
    .setOnCancelListener { finish() }

  private fun showFailure() = showDialog(builder().setMessage(R.string.nanoflow_widget_focus_sessions_failed))

  private fun showDialog(builder: AlertDialog.Builder) {
    dialog?.dismiss()
    dialog = builder.show()
  }

  override fun onDestroy() {
    dialog?.dismiss()
    super.onDestroy()
  }

  companion object {
    internal fun pendingIntent(context: Context, id: Int): PendingIntent {
      val intent = Intent(context, NanoflowWidgetFocusPickerActivity::class.java)
        .putExtra(NanoflowWidgetReceiver.EXTRA_APP_WIDGET_ID, id)
      return PendingIntent.getActivity(context, id, intent, PendingIntent.FLAG_IMMUTABLE)
    }
  }
}
