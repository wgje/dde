package app.nanoflow.host

import android.content.Context
import androidx.work.CoroutineWorker
import androidx.work.Data
import androidx.work.ExistingWorkPolicy
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.WorkerParameters
import java.util.UUID
import kotlinx.coroutines.CancellationException

internal sealed interface NanoflowWidgetUninstallDrainOutcome {
  data object Idle : NanoflowWidgetUninstallDrainOutcome
  data object Completed : NanoflowWidgetUninstallDrainOutcome
  data object Retryable : NanoflowWidgetUninstallDrainOutcome
  data object NeedsReview : NanoflowWidgetUninstallDrainOutcome
}

/**
 * Executes only server-acknowledged uninstalls. Local retirement is delegated to the store's
 * guarded clear, which re-checks the installed host and exact instance under its binding lock, so
 * a widget recreated on the same host id is never removed by an older intent.
 */
internal object NanoflowWidgetUninstallDrain {
  suspend fun run(
    context: Context,
    store: NanoflowWidgetStore,
    outbox: NanoflowWidgetUninstallOutbox,
    remote: NanoflowWidgetUninstallRemote,
    vault: NanoflowWidgetUninstallVault = NanoflowWidgetUninstallVault.forContext(context),
    isInstalled: (Int) -> Boolean = { NanoflowWidgetReceiver.hasInstalledWidgets(context, it) },
    maxIntents: Int = 8,
  ): NanoflowWidgetUninstallDrainOutcome {
    val open = outbox.read()
    if (open.isEmpty()) return NanoflowWidgetUninstallDrainOutcome.Idle
    var sawRetry = false
    var sawReview = false
    var completed = 0
    for (candidate in open.distinctBy { it.operationId }.take(maxIntents)) {
      val claimed = when (val claim = outbox.claim(candidate.operationId)) {
        is NanoflowWidgetUninstallClaim.Claimed -> claim.intent
        NanoflowWidgetUninstallClaim.Busy -> {
          // Another drain owns this intent; keep retrying instead of reporting success.
          sawRetry = true
          continue
        }
        NanoflowWidgetUninstallClaim.Exhausted -> {
          // The retry budget became terminal evidence; the outcome stays inspectable.
          sawReview = true
          continue
        }
      }
      val storedInstanceId = store.readInstanceId(claimed.appWidgetId)
      if (isInstalled(claimed.appWidgetId) && storedInstanceId == claimed.instanceId) {
        // The exact incarnation is live again (registration in flight); never settle it.
        outbox.markFailed(claimed.operationId, "host-still-installed")
        sawRetry = true
        continue
      }
      var credential = vault.read(claimed.operationId)
      if (credential == null) {
        val recovered = try {
          store.captureUninstallCredential(claimed, vault)
        } catch (error: CancellationException) {
          throw error
        } catch (error: Throwable) {
          null
        }
        if (recovered != null) {
          runCatching { vault.put(claimed.operationId, recovered) }
          credential = recovered
        }
      }
      if (credential == null) {
        // A superseded binding can never authenticate this intent again; a missing or
        // transitioning binding is only a bounded retry.
        val binding = try {
          store.readBinding()
        } catch (error: CancellationException) {
          throw error
        } catch (error: Throwable) {
          null
        }
        if (binding != null &&
          (binding.deviceId != claimed.deviceId || binding.bindingGeneration != claimed.bindingGeneration)
        ) {
          outbox.markTerminal(claimed.operationId, "binding-superseded")
          sawReview = true
        } else {
          outbox.markFailed(claimed.operationId, "credential-unavailable")
          sawRetry = true
        }
        continue
      }
      val result = try {
        remote.execute(claimed, credential)
      } catch (error: CancellationException) {
        throw error
      } catch (error: Throwable) {
        NanoflowWidgetTelemetry.warn(
          "widget_uninstall_transport_failed",
          mapOf(
            "operationId" to NanoflowWidgetTelemetry.redactId(claimed.operationId),
            "appWidgetId" to claimed.appWidgetId,
          ),
          error,
        )
        outbox.markFailed(claimed.operationId, "transport-${error.javaClass.simpleName}")
        sawRetry = true
        continue
      }
      when (result) {
        NanoflowWidgetUninstallRemoteResult.Uninstalled,
        NanoflowWidgetUninstallRemoteResult.AlreadyUninstalled -> {
          try {
            store.clearWidgetState(claimed.appWidgetId, claimed.instanceId) {
              isInstalled(claimed.appWidgetId)
            }
          } catch (error: CancellationException) {
            throw error
          } catch (error: Throwable) {
            NanoflowWidgetTelemetry.warn(
              "widget_uninstall_local_retire_failed",
              mapOf("appWidgetId" to claimed.appWidgetId),
              error,
            )
            outbox.markFailed(claimed.operationId, "local-retire-${error.javaClass.simpleName}")
            sawRetry = true
            continue
          }
          if (outbox.remove(claimed.operationId)) {
            runCatching { vault.clear(claimed.operationId) }
            completed += 1
            NanoflowWidgetTelemetry.info(
              "widget_uninstall_confirmed",
              mapOf(
                "appWidgetId" to claimed.appWidgetId,
                "operationId" to NanoflowWidgetTelemetry.redactId(claimed.operationId),
              ),
            )
          }
        }
        is NanoflowWidgetUninstallRemoteResult.Retryable -> {
          outbox.markFailed(claimed.operationId, result.code)
          sawRetry = true
        }
        is NanoflowWidgetUninstallRemoteResult.Terminal -> {
          outbox.markTerminal(claimed.operationId, result.code, result.statusCode)
          sawReview = true
          NanoflowWidgetTelemetry.warn(
            "widget_uninstall_terminal",
            mapOf("appWidgetId" to claimed.appWidgetId, "code" to result.code),
          )
        }
      }
    }
    val remaining = outbox.read()
    runCatching { vault.prune(remaining.mapTo(HashSet()) { it.operationId }) }
    return when {
      sawRetry -> NanoflowWidgetUninstallDrainOutcome.Retryable
      sawReview -> NanoflowWidgetUninstallDrainOutcome.NeedsReview
      completed > 0 -> NanoflowWidgetUninstallDrainOutcome.Completed
      else -> NanoflowWidgetUninstallDrainOutcome.Idle
    }
  }
}

class NanoflowWidgetUninstallWorker(
  appContext: Context,
  workerParams: WorkerParameters,
) : CoroutineWorker(appContext, workerParams) {
  override suspend fun doWork(): Result {
    val outcome = try {
      NanoflowWidgetUninstallDrain.run(
        context = applicationContext,
        store = NanoflowWidgetStore(applicationContext),
        outbox = NanoflowWidgetUninstallOutbox(applicationContext),
        remote = NanoflowWidgetUninstallHttpTransport(),
      )
    } catch (error: CancellationException) {
      throw error
    } catch (error: Throwable) {
      NanoflowWidgetTelemetry.warn("widget_uninstall_worker_failed", error = error)
      return Result.retry()
    }
    return when (outcome) {
      NanoflowWidgetUninstallDrainOutcome.Idle,
      NanoflowWidgetUninstallDrainOutcome.Completed -> Result.success()
      NanoflowWidgetUninstallDrainOutcome.Retryable -> Result.retry()
      NanoflowWidgetUninstallDrainOutcome.NeedsReview -> Result.failure()
    }
  }

  companion object {
    internal const val UNIQUE_WORK_NAME = "nanoflow-widget-uninstall-outbox"

    fun enqueue(context: Context): UUID {
      val request = OneTimeWorkRequestBuilder<NanoflowWidgetUninstallWorker>()
        .setInputData(Data.Builder().putString("reason", "widget-deleted").build())
        .build()
      WorkManager.getInstance(context).enqueueUniqueWork(
        UNIQUE_WORK_NAME,
        ExistingWorkPolicy.APPEND_OR_REPLACE,
        request,
      )
      return request.id
    }
  }
}

/**
 * Startup/periodic wake for a committed intent whose enqueue was lost with the process.
 * WorkManager persists retry state across process death and reboot; this hook also re-arms the
 * 15-minute periodic refresh so a device with no widgets left keeps waking until settlement.
 */
internal object NanoflowWidgetUninstallRecovery {
  suspend fun resumeIfNeeded(context: Context) {
    val hasOpen = try {
      NanoflowWidgetUninstallOutbox(context).hasOpen()
    } catch (error: CancellationException) {
      throw error
    } catch (error: Throwable) {
      NanoflowWidgetTelemetry.warn("widget_uninstall_recovery_state_unreadable", error = error)
      return
    }
    if (!hasOpen) return
    try {
      NanoflowWidgetUninstallWorker.enqueue(context)
    } catch (error: CancellationException) {
      throw error
    } catch (error: Throwable) {
      NanoflowWidgetTelemetry.warn("widget_uninstall_recovery_enqueue_failed", error = error)
    }
    try {
      NanoflowWidgetRefreshWorker.syncPeriodicRefresh(context, enabled = true)
    } catch (error: CancellationException) {
      throw error
    } catch (error: Throwable) {
      NanoflowWidgetTelemetry.warn("widget_uninstall_recovery_periodic_failed", error = error)
    }
  }
}
