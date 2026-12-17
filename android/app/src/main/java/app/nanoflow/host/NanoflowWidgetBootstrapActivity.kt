package app.nanoflow.host

import android.app.Activity
import android.appwidget.AppWidgetManager
import android.content.Context
import android.content.Intent
import android.os.Bundle
import android.widget.Toast
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

class NanoflowWidgetBootstrapActivity : Activity() {
  private val bootstrapScope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
  private var bootstrapOwner: NanoflowWidgetBootstrapOwner? = null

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

  override fun onDestroy() {
    bootstrapOwner?.let { owner ->
      NanoflowWidgetBootstrapProcessCoordinator.detach(owner)
    }
    bootstrapOwner = null
    bootstrapScope.cancel()
    super.onDestroy()
  }

  private fun handleBootstrapIntent(intent: Intent?) {
    val owner = bootstrapOwner ?: return
    NanoflowWidgetBootstrapProcessCoordinator.submit(owner, intent?.data)
  }

  private fun handleBootstrapOutcome(outcome: NanoflowWidgetBootstrapOutcome) {
    when (outcome) {
      is NanoflowWidgetBootstrapOutcome.Completed -> {
        if (outcome.accepted) {
          handleAcceptedBootstrap(outcome.appWidgetId)
        } else if (outcome.ownerSelected && outcome.appWidgetId != null) {
          relaunchOwnerContinuation(outcome.appWidgetId)
        } else if (outcome.ownerRecoveryRequired && outcome.appWidgetId != null) {
          relaunchOwnerRecoveryContinuation(outcome.appWidgetId)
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
    // The selected owner and final nonce already live in owner prefs. Resume the registration
    // phase through that durable attempt rather than opening an ordinary workspace tab.
    bootstrapScope.launch {
      try {
        startActivity(
          NanoflowTwaLauncherActivity.intentForOwnerContextContinuation(
            applicationContext,
            appWidgetId,
          ),
        )
      } catch (cancelled: CancellationException) {
        throw cancelled
      } catch (error: Throwable) {
        reportBootstrapCompletionFailure("owner-registration-launch", error)
        showBootstrapToast(R.string.nanoflow_widget_bootstrap_failed_toast)
      } finally {
        finish()
      }
    }
  }

  private fun relaunchOwnerRecoveryContinuation(appWidgetId: Int) {
    // The persisted recovery marker forces the launcher into the explicit confirmation path;
    // it cannot degrade to an ordinary workspace URL while recovery is required.
    attemptOwnerRecoveryLaunch(
      launch = {
        startActivity(
          NanoflowTwaLauncherActivity.intentForWidget(
            applicationContext,
            appWidgetId,
            NanoFlowLaunchIntent.OPEN_WORKSPACE,
          ),
        )
      },
      finish = ::finish,
      reportFailure = { step, error ->
        reportBootstrapCompletionFailure(step, error)
        showBootstrapToast(R.string.nanoflow_widget_bootstrap_failed_toast)
      },
    )
  }

  private fun handleAcceptedBootstrap(appWidgetId: Int?) {
    // Refresh scheduling is owned by bootstrap consumption (NanoflowWidgetBootstrapProcessCoordinator)
    // so a process death after the binding commits cannot drop the first refresh. Render from the
    // local cache first so the accepted widget updates before periodic scheduling and HOME launch.
    bootstrapScope.launch {
      completeAcceptedBootstrap(
        renderOnly = {
          renderAcceptedBootstrapWidgetOnly(
            applicationContext,
            appWidgetId,
          )
        },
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

internal var acceptedBootstrapRenderGateForTest: (suspend () -> Unit)? = null
internal var acceptedBootstrapStoreFactoryForTest: ((Context) -> NanoflowWidgetStore)? = null

/**
 * Cache-only widget render used after binding acceptance and before scheduling or leaving.
 * Publication reuses the process binding fence so a deferred build cannot overwrite a newer owner.
 */
internal suspend fun renderAcceptedBootstrapWidgetOnly(
  context: Context,
  appWidgetId: Int?,
): Boolean {
  val id = appWidgetId ?: return false
  val appContext = context.applicationContext
  val store = acceptedBootstrapStoreFactoryForTest?.invoke(appContext) ?: NanoflowWidgetStore(appContext)
  val renderTicket = store.issueFocusHintRenderTicket(id) ?: return false
  acceptedBootstrapRenderGateForTest?.invoke()
  return withContext(Dispatchers.IO) {
    NanoflowWidgetReceiver.renderAndApplyWidget(
      context = appContext,
      appWidgetManager = AppWidgetManager.getInstance(appContext),
      repository = NanoflowWidgetRepository(appContext, store),
      appWidgetId = id,
      store = store,
      commitIfCurrent = renderTicket::commitIfCurrent,
    )
  }
}

internal inline fun attemptOwnerRecoveryLaunch(
  launch: () -> Unit,
  finish: () -> Unit,
  reportFailure: (String, Throwable) -> Unit,
) {
  try {
    launch()
  } catch (error: Throwable) {
    runCatching { reportFailure("owner-recovery-launch", error) }
  } finally {
    try {
      finish()
    } catch (error: Throwable) {
      runCatching { reportFailure("finish", error) }
    }
  }
}

internal suspend fun completeAcceptedBootstrap(
  renderOnly: suspend () -> Unit,
  syncPeriodicRefresh: () -> Unit,
  launchHome: () -> Unit,
  finish: () -> Unit,
  reportFailure: (String, Throwable) -> Unit,
) {
  try {
    attemptBootstrapCompletionStep(
      step = "render-only",
      reportFailure = reportFailure,
      action = renderOnly,
    )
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

private suspend inline fun attemptBootstrapCompletionStep(
  step: String,
  reportFailure: (String, Throwable) -> Unit,
  action: suspend () -> Unit,
) {
  try {
    action()
  } catch (cancelled: CancellationException) {
    throw cancelled
  } catch (error: Throwable) {
    runCatching { reportFailure(step, error) }
  }
}
