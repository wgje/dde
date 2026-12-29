package app.nanoflow.host

import android.content.Context
import androidx.work.BackoffPolicy
import androidx.work.Constraints
import androidx.work.CoroutineWorker
import androidx.work.Data
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.WorkerParameters
import androidx.work.await
import java.util.UUID
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch

/** Diagnostics contain only stage labels and non-secret boolean/status fields. */
private fun logUninstallStage(
  stage: String,
  intent: NanoflowWidgetUninstallIntent? = null,
  fields: Map<String, Any?> = emptyMap(),
) {
  val safeFields = linkedMapOf<String, Any?>("stage" to stage)
  intent?.operationId?.let { safeFields["operationId"] = NanoflowWidgetTelemetry.redactId(it) }
  safeFields.putAll(fields)
  NanoflowWidgetTelemetry.info("widget_uninstall_stage", safeFields)
}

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
    networkAvailable: () -> Boolean = { true },
    networkSnapshot: NanoflowWidgetUninstallNetworkSnapshot? = null,
  ): NanoflowWidgetUninstallDrainOutcome {
    val open = outbox.read()
    if (open.isEmpty()) return NanoflowWidgetUninstallDrainOutcome.Idle
    // Do not spend the finite retry budget or touch credentials while the app-visible default
    // network is unusable. WorkManager will re-deliver this same durable intent when it returns.
    if (!networkAvailable()) {
      logUninstallNetworkGate("claim-preflight", networkSnapshot, matches = false)
      NanoflowWidgetTelemetry.info("widget_uninstall_network_unavailable")
      return NanoflowWidgetUninstallDrainOutcome.Retryable
    }
    if (!isSnapshotCurrent(context, networkSnapshot)) {
      logUninstallNetworkGate("claim-preflight", networkSnapshot, matches = false)
      return NanoflowWidgetUninstallDrainOutcome.Retryable
    }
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
      if (!isSnapshotCurrent(context, networkSnapshot)) {
        logUninstallNetworkGate("before-vault", networkSnapshot, matches = false)
        outbox.releaseAttempt(claimed.operationId, "NETWORK_UNAVAILABLE")
        sawRetry = true
        continue
      }
      val storedInstanceId = store.readInstanceId(claimed.appWidgetId)
      val hostInstalled = isInstalled(claimed.appWidgetId)
      if (hostInstalled && storedInstanceId == claimed.instanceId) {
        val currentActivationId = runCatching {
          store.readCurrentCommittedActivationId(
            claimed.appWidgetId, claimed.instanceId, claimed.deviceId, claimed.bindingGeneration,
          )
        }.getOrNull()
        if (currentActivationId != null && currentActivationId != claimed.activationId) {
          outbox.markTerminal(claimed.operationId, "WIDGET_ACTIVATION_MISMATCH", 409)
          sawReview = true
          continue
        }
      }
      if (hostInstalled && storedInstanceId == claimed.instanceId) {
        // The exact incarnation is live again (registration in flight); never settle it.
        outbox.markFailed(claimed.operationId, "host-still-installed")
        sawRetry = true
        continue
      }
      logUninstallStage("credential-read-started", claimed)
      var credential = vault.read(claimed.operationId)
      logUninstallStage("credential-read-finished", claimed, mapOf("present" to (credential != null)))
      if (credential == null) {
        logUninstallStage("binding-capture-started", claimed)
        val recovered = try {
          store.captureUninstallCredential(claimed, vault)
        } catch (error: CancellationException) {
          throw error
        } catch (error: Throwable) {
          null
        }
        logUninstallStage("binding-capture-finished", claimed, mapOf("recovered" to (recovered != null)))
        if (recovered != null) {
          runCatching { vault.put(claimed.operationId, recovered) }
          credential = recovered
        }
      }
      if (credential == null) {
        logUninstallStage("binding-read-started", claimed)
        val binding = try {
          store.readBinding()
        } catch (error: CancellationException) {
          throw error
        } catch (error: Throwable) {
          null
        }
        logUninstallStage("binding-read-finished", claimed, mapOf("present" to (binding != null)))
        if (binding != null &&
          (binding.deviceId != claimed.deviceId || binding.bindingGeneration != claimed.bindingGeneration)
        ) {
          outbox.markTerminal(claimed.operationId, "binding-superseded")
          sawReview = true
        } else if (binding != null && store.settleUninstallOriginFailure(claimed, outbox)) {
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
          logUninstallStage("state-cleanup-started", claimed)
          try {
            val cleared = store.clearWidgetState(claimed.appWidgetId, claimed.instanceId) {
              isInstalled(claimed.appWidgetId)
            }
            logUninstallStage("state-cleanup-finished", claimed, mapOf("cleared" to cleared))
          } catch (error: CancellationException) {
            throw error
          } catch (error: Throwable) {
            logUninstallStage(
              "state-cleanup-finished",
              claimed,
              mapOf("cleared" to false, "errorType" to error.javaClass.simpleName),
            )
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
          if (result.code == "TRANSPORT_BUSY" || result.code == "NETWORK_UNAVAILABLE") {
            outbox.releaseAttempt(claimed.operationId, result.code)
          } else {
            outbox.markFailed(claimed.operationId, result.code)
          }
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
      // Open intents beyond the batch bound must not be reported as settled: retry this same
      // node so the bounded scheduler continues without appending new work.
      sawRetry || remaining.isNotEmpty() -> NanoflowWidgetUninstallDrainOutcome.Retryable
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
    // A request persisted by the previous release has no schedule version. It must never touch
    // the transport or spend its own retry budget; hand the durable outbox to the versioned,
    // connectivity-constrained queue instead.
    if (inputData.getInt(SCHEDULE_VERSION_KEY, 0) < SCHEDULE_VERSION) {
      return forwardLegacySchedule()
    }
    val networkSnapshot = captureValidatedDefaultNetwork(applicationContext)
    val outcome = try {
      NanoflowWidgetUninstallDrain.run(
        context = applicationContext,
        store = NanoflowWidgetStore(applicationContext),
        outbox = NanoflowWidgetUninstallOutbox(applicationContext),
        remote = remoteProviderForTest?.invoke(applicationContext)
          ?: NanoflowWidgetUninstallHttpTransport(applicationContext, expectedNetwork = networkSnapshot),
        networkAvailable = {
          networkAvailableProviderForTest?.invoke() ?: hasValidatedDefaultNetwork(applicationContext)
        },
        networkSnapshot = networkSnapshot,
      )
    } catch (error: CancellationException) {
      NanoflowWidgetTelemetry.info("widget_uninstall_worker_cancelled")
      throw error
    } catch (error: Throwable) {
      NanoflowWidgetTelemetry.warn("widget_uninstall_worker_failed", error = error)
      return Result.retry()
    }
    val result = when (outcome) {
      NanoflowWidgetUninstallDrainOutcome.Idle,
      NanoflowWidgetUninstallDrainOutcome.Completed -> Result.success()
      NanoflowWidgetUninstallDrainOutcome.Retryable -> Result.retry()
      NanoflowWidgetUninstallDrainOutcome.NeedsReview -> Result.failure()
    }
    settleWidgetPeriodicRefresh(applicationContext)
    return result
  }
  private suspend fun forwardLegacySchedule(): Result {
    val hasOpen = try {
      NanoflowWidgetUninstallOutbox(applicationContext).hasOpen()
    } catch (error: CancellationException) {
      throw error
    } catch (error: Throwable) {
      NanoflowWidgetTelemetry.warn("widget_uninstall_legacy_state_unreadable", error = error)
      true
    }
    if (!hasOpen) return Result.success()
    // Retrying this legacy node only retries the handoff; it never performs a transport attempt.
    return if (recoverDurably(applicationContext)) Result.success() else Result.retry()
  }

  companion object {
    internal const val SCHEDULE_VERSION = 2
    internal const val SCHEDULE_VERSION_KEY = "scheduleVersion"
    internal const val UNIQUE_WORK_NAME = "nanoflow-widget-uninstall-outbox-v$SCHEDULE_VERSION"
    internal const val LEGACY_UNIQUE_WORK_NAME = "nanoflow-widget-uninstall-outbox"
    internal const val BACKOFF_SECONDS = 10L
    internal var remoteProviderForTest: ((Context) -> NanoflowWidgetUninstallRemote)? = null
    internal var networkAvailableProviderForTest: (() -> Boolean)? = null

    /**
     * A capture appends so an intent written while a drain is already running is processed by the
     * next node instead of waiting for another wake. Work requires connectivity, so an offline
     * capture waits without spending retry attempts or accruing backoff.
     */
    fun enqueue(context: Context): UUID {
      val request = buildRequest()
      WorkManager.getInstance(context).enqueueUniqueWork(
        UNIQUE_WORK_NAME,
        ExistingWorkPolicy.APPEND_OR_REPLACE,
        request,
      )
      return request.id
    }

    /**
     * Startup/periodic recovery for an intent whose enqueue was lost with the process. KEEP
     * re-arms only when nothing is pending: a queued drain already reads every open intent, so
     * repeated wakes cannot grow the chain. WorkManager applies this check atomically.
     * True only after the enqueue transaction has committed.
     */
    internal suspend fun recoverDurably(context: Context): Boolean {
      return try {
        WorkManager.getInstance(context).enqueueUniqueWork(
          UNIQUE_WORK_NAME,
          ExistingWorkPolicy.KEEP,
          buildRequest(),
        ).await()
        true
      } catch (error: CancellationException) {
        throw error
      } catch (error: Throwable) {
        NanoflowWidgetTelemetry.warn("widget_uninstall_schedule_await_failed", error = error)
        false
      }
    }

    /** Only the unversioned predecessor; the versioned queue is left untouched. */
    internal fun cancelLegacySchedule(context: Context) {
      WorkManager.getInstance(context).cancelUniqueWork(LEGACY_UNIQUE_WORK_NAME)
    }

    internal fun buildRequest() = OneTimeWorkRequestBuilder<NanoflowWidgetUninstallWorker>()
      .setInputData(
        Data.Builder()
          .putString("reason", "widget-deleted")
          .putInt(SCHEDULE_VERSION_KEY, SCHEDULE_VERSION)
          .build(),
      )
      .setConstraints(
        Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build(),
      )
      .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, BACKOFF_SECONDS, TimeUnit.SECONDS)
      .build()
  }
}

/**
 * Terminal hook: keep the 15-minute refresh only while a widget or an actionable intent remains.
 * It runs through the lifecycle FIFO so a concurrent placement/binding cannot lose its wake.
 */
internal suspend fun settleWidgetPeriodicRefresh(context: Context) {
  try {
    NanoflowWidgetLifecycleCallbackProcessCoordinator.settleUninstallPeriodicRefresh(context)
  } catch (error: CancellationException) {
    throw error
  } catch (error: Throwable) {
    NanoflowWidgetTelemetry.warn("widget_uninstall_periodic_settle_failed", error = error)
  }
}

/**
 * Startup/periodic wake for a committed intent whose enqueue was lost with the process.
 * WorkManager persists retry state across process death and reboot; this hook also re-arms the
 * 15-minute periodic refresh so a device with no widgets left keeps waking until settlement.
 */
internal object NanoflowWidgetUninstallRecovery {
  private val startupScope = CoroutineScope(SupervisorJob() + Dispatchers.IO)

  /** App launch hook: a lost enqueue is re-armed without blocking the trampoline. */
  fun wake(context: Context) {
    val appContext = context.applicationContext
    startupScope.launch { resumeIfNeeded(appContext) }
  }

  /** @return false when an open intent could not be handed to the constrained queue. */
  suspend fun resumeIfNeeded(context: Context): Boolean {
    val hasOpen = try {
      NanoflowWidgetUninstallOutbox(context).hasOpen()
    } catch (error: CancellationException) {
      throw error
    } catch (error: Throwable) {
      NanoflowWidgetTelemetry.warn("widget_uninstall_recovery_state_unreadable", error = error)
      return false
    }
    if (!hasOpen) {
      // Nothing left to settle: retire a stale unversioned chain so it cannot run its old
      // schedule after the upgrade, and stop the periodic wake once no widget remains.
      runCatching { NanoflowWidgetUninstallWorker.cancelLegacySchedule(context) }
      settleWidgetPeriodicRefresh(context)
      return true
    }
    val armed = try {
      NanoflowWidgetUninstallWorker.recoverDurably(context)
    } catch (error: CancellationException) {
      throw error
    } catch (error: Throwable) {
      NanoflowWidgetTelemetry.warn("widget_uninstall_recovery_enqueue_failed", error = error)
      false
    }
    if (!armed) return false
    // Only after the constrained queue is durable may the pre-upgrade chain be retired.
    runCatching { NanoflowWidgetUninstallWorker.cancelLegacySchedule(context) }
    try {
      NanoflowWidgetRefreshWorker.syncPeriodicRefresh(context, enabled = true)
    } catch (error: CancellationException) {
      throw error
    } catch (error: Throwable) {
      NanoflowWidgetTelemetry.warn("widget_uninstall_recovery_periodic_failed", error = error)
    }
    return true
  }
}
