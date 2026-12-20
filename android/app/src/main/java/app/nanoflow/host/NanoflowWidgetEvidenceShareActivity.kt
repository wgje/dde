package app.nanoflow.host

import android.app.PendingIntent
import android.content.ClipData
import android.content.Context
import android.content.Intent
import android.os.Bundle
import android.widget.Toast
import androidx.activity.ComponentActivity
import androidx.core.content.FileProvider
import androidx.lifecycle.lifecycleScope
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch

/**
 * Non-exported share trampoline for the widget replay diagnostic action.
 *
 * The activity only reads the current binding and its own replay evidence. It never accepts
 * owner, generation, file path or content from the launching intent. The chooser receives a
 * read-only FileProvider URI for a single app-private cache file.
 */
class NanoflowWidgetEvidenceShareActivity : ComponentActivity() {
  private var handled = false

  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)
    if (savedInstanceState != null || handled) {
      finish()
      return
    }
    handled = true
    val appWidgetId = intent.getIntExtra(
      NanoflowWidgetReceiver.EXTRA_APP_WIDGET_ID,
      android.appwidget.AppWidgetManager.INVALID_APPWIDGET_ID,
    )
    NanoflowWidgetTelemetry.info(
      "widget_replay_evidence_share_opened",
      mapOf("appWidgetId" to appWidgetId),
    )
    lifecycleScope.launch {
      val prepared = try {
        NanoflowWidgetReplayEvidenceShareExporter.prepareCurrentOwner(applicationContext)
      } catch (error: CancellationException) {
        throw error

      } catch (error: NanoflowWidgetReplayEvidenceShareCorruptException) {
        NanoflowWidgetTelemetry.warn("widget_replay_evidence_share_corrupt")
        Toast.makeText(
          applicationContext,
          R.string.nanoflow_widget_evidence_share_failed,
          Toast.LENGTH_LONG,
        ).show()
        null
      } catch (error: Throwable) {
        NanoflowWidgetTelemetry.warn(
          "widget_replay_evidence_share_failed",
          mapOf("errorType" to error.javaClass.simpleName),
        )
        Toast.makeText(
          applicationContext,
          R.string.nanoflow_widget_evidence_share_failed,
          Toast.LENGTH_LONG,
        ).show()
        null
      }
      val binding = try {
        NanoflowWidgetStore(applicationContext).readBinding()
      } catch (error: CancellationException) {
        throw error
      } catch (_: Throwable) {
        null
      }
      if (prepared == null || !NanoflowWidgetReplayEvidenceShareExporter.bindingMatches(prepared, binding)) {
        prepared?.let { NanoflowWidgetReplayEvidenceShareExporter.discard(it.file) }
        finish()
        return@launch
      }
      if (prepared.partial) {
        Toast.makeText(
          applicationContext,
          R.string.nanoflow_widget_evidence_share_partial,
          Toast.LENGTH_LONG,
        ).show()
      }
      try {
        startShare(prepared)
      } catch (error: CancellationException) {
        throw error
      } catch (error: Throwable) {
        NanoflowWidgetTelemetry.warn(
          "widget_replay_evidence_share_failed",
          mapOf("errorType" to error.javaClass.simpleName),
        )
        Toast.makeText(
          applicationContext,
          R.string.nanoflow_widget_evidence_share_failed,
          Toast.LENGTH_LONG,
        ).show()
        NanoflowWidgetReplayEvidenceShareExporter.discard(prepared.file)
      } finally {
        finish()
      }
    }
  }

  private fun startShare(prepared: NanoflowWidgetReplayEvidenceShareFile) {
    val authority = "$packageName.fileprovider"
    val uri = FileProvider.getUriForFile(this, authority, prepared.file)
    startActivity(
      Intent.createChooser(
        buildShareIntent(this, uri),
        getString(R.string.nanoflow_widget_evidence_share_chooser),
      ),
    )
  }

  companion object {
    /** Read-only single-URI share intent; the chooser target must not receive write access. */
    internal fun buildShareIntent(context: Context, uri: android.net.Uri): Intent =
      Intent(Intent.ACTION_SEND).apply {
        type = "application/json"
        putExtra(Intent.EXTRA_STREAM, uri)
        putExtra(Intent.EXTRA_SUBJECT, context.getString(R.string.nanoflow_widget_evidence_share_subject))
        clipData = ClipData.newRawUri(context.getString(R.string.nanoflow_widget_evidence_share_subject), uri)
        addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
      }

    internal fun pendingIntent(context: Context, appWidgetId: Int): PendingIntent {
      val intent = Intent(context, NanoflowWidgetEvidenceShareActivity::class.java).apply {
        putExtra(NanoflowWidgetReceiver.EXTRA_APP_WIDGET_ID, appWidgetId)
        addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
      }
      val flags = PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
      val requestCode = (appWidgetId.toString() + "|widget-evidence-share").hashCode()
      return PendingIntent.getActivity(context, requestCode, intent, flags)
    }
  }
}