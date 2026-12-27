package app.nanoflow.host

import android.app.Activity
import android.content.Intent
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.widget.Toast
import androidx.lifecycle.LiveData
import androidx.lifecycle.Observer
import androidx.work.WorkInfo
import androidx.work.WorkManager
import java.util.UUID

class NanoflowWidgetBootstrapActivity : Activity() {
  private var bootstrapOwner: NanoflowWidgetBootstrapOwner? = null
  private val homeHandoff = NanoflowWidgetBootstrapHomeHandoff()

  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)
    bootstrapOwner = NanoflowWidgetBootstrapProcessCoordinator.attach(
      applicationContext,
      ::handleBootstrapOutcome,
    )
    handleBootstrapIntent(intent)
  }

  override fun onNewIntent(intent: Intent) {
    super.onNewIntent(intent)
    setIntent(intent)
    handleBootstrapIntent(intent)
  }

  override fun onStop() {
    if (homeHandoff.cancel()) finish()
    super.onStop()
  }

  override fun onDestroy() {
    homeHandoff.cancel()
    bootstrapOwner?.let { owner ->
      NanoflowWidgetBootstrapProcessCoordinator.detach(owner)
    }
    bootstrapOwner = null
    super.onDestroy()
  }

  private fun handleBootstrapIntent(intent: Intent?) {
    homeHandoff.cancel()
    val owner = bootstrapOwner ?: return
    NanoflowWidgetBootstrapProcessCoordinator.submit(owner, intent?.data)
  }

  private fun handleBootstrapOutcome(outcome: NanoflowWidgetBootstrapOutcome) {
    when (outcome) {
      is NanoflowWidgetBootstrapOutcome.Completed -> {
        if (outcome.accepted) {
          returnAfterTargetedRefresh(outcome.refreshWorkId)
        } else if ((outcome.ownerSelected || outcome.ownerRecoveryRequired) && outcome.appWidgetId != null) {
          relaunchOwnerContinuation(outcome.appWidgetId)
        } else {
          showBootstrapToast(R.string.nanoflow_widget_bootstrap_failed_toast)
          finish()
        }
      }
      is NanoflowWidgetBootstrapOutcome.Failed -> {
        NanoflowWidgetTelemetry.warn(
          event = "widget_bootstrap_callback_delivery_failed",
          fields = mapOf(
            "generation" to outcome.generation,
            "requestFingerprint" to outcome.fingerprint,
            "errorType" to outcome.exceptionType,
          ),
        )
        showBootstrapToast(R.string.nanoflow_widget_bootstrap_failed_toast)
        finish()
      }
    }
  }

  private fun relaunchOwnerContinuation(appWidgetId: Int) {
    // Owner selected or conflict recovery required: return to the launcher. The launcher shows
    // explicit recovery confirmation before replacing the instance identity and continuing.
    startActivity(
      NanoflowTwaLauncherActivity.intentForWidget(
        applicationContext,
        appWidgetId,
        NanoFlowLaunchIntent.OPEN_WORKSPACE,
      )
    )
    finish()
  }

  private fun returnAfterTargetedRefresh(workId: UUID?) {
    if (workId == null) {
      handleAcceptedBootstrap()
      return
    }
    try {
      val work = WorkManager.getInstance(applicationContext).getWorkInfoByIdLiveData(workId)
      homeHandoff.await(work, ::handleAcceptedBootstrap)
    } catch (error: Exception) {
      homeHandoff.cancel()
      reportBootstrapCompletionFailure("observe-first-refresh", error)
      handleAcceptedBootstrap()
    }
  }

  private fun handleAcceptedBootstrap() {
    // Refresh scheduling is owned by bootstrap consumption (NanoflowWidgetBootstrapProcessCoordinator)
    // so a process death after the binding commits cannot drop the first refresh.
    completeAcceptedBootstrap(
      syncPeriodicRefresh = {
        NanoflowWidgetRefreshWorker.syncPeriodicRefresh(
          applicationContext,
          enabled = NanoflowWidgetReceiver.hasInstalledWidgets(applicationContext),
        )
      },
      launchHome = ::returnToWidgetHostSurface,
      finish = ::finish,
      reportFailure = ::reportBootstrapCompletionFailure,
    )
  }

  private fun showBootstrapToast(messageResId: Int) {
    Toast.makeText(applicationContext, getString(messageResId), Toast.LENGTH_SHORT).show()
  }

  private fun reportBootstrapCompletionFailure(step: String, error: Throwable) {
    NanoflowWidgetTelemetry.warn(
      event = "widget_bootstrap_completion_step_failed",
      fields = mapOf(
        "step" to step,
        "errorClass" to (error::class.simpleName ?: "unknown"),
      ),
      error = error,
    )
  }

  private fun returnToWidgetHostSurface() {
    val homeIntent = Intent(Intent.ACTION_MAIN).apply {
      addCategory(Intent.CATEGORY_HOME)
      flags = Intent.FLAG_ACTIVITY_NEW_TASK
    }

    startActivity(homeIntent)
    NanoflowWidgetTelemetry.info("widget_bootstrap_return_home_started")
  }
}

/** Observes the exact refresh without changing its durable scheduling. */
internal class NanoflowWidgetBootstrapHomeHandoff(
  private val handler: Handler = Handler(Looper.getMainLooper()),
) {
  private var detach: (() -> Unit)? = null

  fun await(work: LiveData<WorkInfo?>, onReady: () -> Unit) {
    cancel()
    val complete = Runnable { if (cancel()) onReady() }
    val observer = Observer<WorkInfo?> { if (it?.state?.isFinished == true) complete.run() }
    detach = {
      handler.removeCallbacks(complete)
      work.removeObserver(observer)
    }
    if (handler.postDelayed(complete, MAX_HOME_HANDOFF_MS)) {
      work.observeForever(observer)
    } else {
      complete.run()
    }
  }

  fun cancel(): Boolean {
    val remove = detach ?: return false
    detach = null
    remove()
    return true
  }

  private companion object {
    const val MAX_HOME_HANDOFF_MS = 7_500L
  }
}

internal fun completeAcceptedBootstrap(
  syncPeriodicRefresh: () -> Unit,
  launchHome: () -> Unit,
  finish: () -> Unit,
  reportFailure: (String, Throwable) -> Unit,
) {
  try {
    attemptBootstrapCompletionStep(
      step = "periodic-refresh-sync",
      reportFailure = reportFailure,
      action = syncPeriodicRefresh,
    )
    attemptBootstrapCompletionStep(
      step = "home-launch",
      reportFailure = reportFailure,
      action = launchHome,
    )
  } finally {
    try {
      finish()
    } catch (error: Throwable) {
      runCatching { reportFailure("finish", error) }
    }
  }
}

private inline fun attemptBootstrapCompletionStep(
  step: String,
  reportFailure: (String, Throwable) -> Unit,
  action: () -> Unit,
) {
  try {
    action()
  } catch (error: Throwable) {
    runCatching { reportFailure(step, error) }
  }
}
