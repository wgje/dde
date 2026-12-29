package app.nanoflow.host

import android.appwidget.AppWidgetManager
import android.content.Context
import android.os.SystemClock
import androidx.work.CoroutineWorker
import androidx.work.Data
import androidx.work.ExistingWorkPolicy
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.ListenableWorker
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.Operation
import androidx.work.PeriodicWorkRequestBuilder
import androidx.work.WorkInfo
import androidx.work.WorkManager
import androidx.work.WorkerParameters
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.tasks.await
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import java.util.concurrent.TimeUnit
import java.util.UUID

internal fun widgetDirtyFocusSessionId(values: Map<String, String>): String? =
  NanoflowWidgetFocusHintPayload.parse(values)?.sessionId?.takeIf(::isCanonicalWidgetFocusSession)

internal fun enqueueWidgetDirtyRefresh(context: Context, focusSessionId: String?): Operation? =
  if (focusSessionId != null) {
    NanoflowWidgetRefreshWorker.enqueueFocusHintRefresh(
      context = context,
      reason = "widget-dirty-push-focus",
      focusSessionId = focusSessionId,
    )
  } else {
    NanoflowWidgetPushSignalWorker.enqueue(context, reason = "widget-dirty-push")
  }

internal fun recoverDeletedWidgetPushes(context: Context) {
  if (!NanoflowWidgetReceiver.hasInstalledWidgets(context)) return

  // FCM cannot identify the lost messages. Reconcile every installed widget from the server.
  nanoflowWidgetAttemptSafely({ NanoflowWidgetTwaSessionRefresh.markDirty(context) })
  nanoflowWidgetAttemptSafely({
    NanoflowWidgetPushSignalWorker.enqueue(context, reason = "widget-push-messages-deleted")
  })
}

internal class NanoflowWidgetAuthoritativeRefreshAttemptRegistry :
  NanoflowWidgetAuthoritativeRefreshAttemptRegistryCore()

internal object NanoflowWidgetRefreshExecution {
  private val sharedRefreshMutex = Mutex()

  suspend fun retryOnUnexpectedFailure(
    reportFailure: (Exception) -> Unit,
    refresh: suspend () -> ListenableWorker.Result,
  ): ListenableWorker.Result = try {
    refresh()
  } catch (cancelled: CancellationException) {
    throw cancelled
  } catch (error: Exception) {
    runCatching { reportFailure(error) }
    ListenableWorker.Result.retry()
  }

  suspend fun <T> run(input: Data, reason: String, refresh: suspend () -> T): T {
    // WorkManager serializes each bootstrap binding's chain. Refresh tickets fence publication.
    val bindingScopedBootstrap = reason == "bootstrap-callback-target" &&
      input.getInt(NanoflowWidgetTargetedRefresh.TARGET_APP_WIDGET_ID_KEY, AppWidgetManager.INVALID_APPWIDGET_ID) > 0 &&
      input.getInt(NanoflowWidgetTargetedRefresh.PENDING_REFRESH_GENERATION_KEY, 0) > 0 &&
      input.getLong(NanoflowWidgetTargetedRefresh.PENDING_REFRESH_EPOCH_KEY, -1L) >= 0L
    return if (bindingScopedBootstrap) refresh() else sharedRefreshMutex.withLock { refresh() }
  }
}

class NanoflowWidgetRefreshWorker(
  appContext: Context,
  workerParams: WorkerParameters,
) : CoroutineWorker(appContext, workerParams) {
  override suspend fun doWork(): Result {
    val reason = inputData.getString("reason") ?: "unknown"
    // Setup and finalization also run outside the stage-level retry handler. An uncaught
    // failure here would fail dependent refresh work that already covers newer dirty pushes.
    return NanoflowWidgetRefreshExecution.retryOnUnexpectedFailure(reportFailure = { error ->
      NanoflowWidgetTelemetry.warn("widget_refresh_failed", mapOf("reason" to reason, "stage" to "worker"), error)
      NanoflowSentry.captureUnexpected(error, "widget_refresh_worker_failed")
    }) {
      NanoflowWidgetRefreshExecution.run(inputData, reason) { runRefresh(reason) }
    }
  }

  private suspend fun runRefresh(reason: String): Result {
    val repository = NanoflowWidgetRepository(applicationContext)
    val appWidgetManager = AppWidgetManager.getInstance(applicationContext)
    val globalRefresh = !inputData.keyValueMap.containsKey(NanoflowWidgetTargetedRefresh.TARGET_APP_WIDGET_ID_KEY) &&
      !inputData.keyValueMap.containsKey(NanoflowWidgetTargetedRefresh.FOCUS_REFRESH_SESSION_KEY)
    val recordGlobalCompletion = NanoflowWidgetRefreshCoalescer.shouldRecordGlobalCompletion(reason, globalRefresh)
    val sessionStartedAtMs = inputData.getLong(NanoflowWidgetTwaSessionRefresh.TWA_SESSION_STARTED_AT_KEY, 0L)
    val probeAtMs = inputData.getLong(NanoflowWidgetTwaSessionRefresh.TWA_SESSION_PROBE_AT_KEY, 0L)
      .takeIf { it > 0L } ?: sessionStartedAtMs
    if (NanoflowWidgetTwaSessionRefresh.isBurstReason(reason) &&
      NanoflowWidgetTwaSessionRefresh.shouldSkipAfterGlobalRefresh(
        probeAtMs = probeAtMs,
        lastGlobalRefreshCompletedAtMs = NanoflowWidgetRefreshCoalescer.lastCompletedAt(applicationContext),
      )
    ) {
      NanoflowWidgetTelemetry.info("widget_twa_session_refresh_skipped_global", mapOf("reason" to reason))
      return Result.success()
    }
    val consumesGlobalPending = globalRefresh && !NanoflowWidgetPushSignalWorker.isGlobalPush(reason)
    if (consumesGlobalPending) NanoflowWidgetRefreshCoalescer.takePending(applicationContext)
    NanoflowWidgetUninstallRecovery.resumeIfNeeded(applicationContext)
    NanoflowWidgetTelemetry.info("widget_refresh_started", mapOf("reason" to reason))
    if (runAttemptCount > 0 && clearCompletedPendingBootstrapRefresh(applicationContext, inputData)) {
      NanoflowWidgetTelemetry.info("widget_bootstrap_refresh_reused_settlement", mapOf("reason" to reason))
      return Result.success()
    }
    NanoflowWidgetTargetedRefresh.recoverPendingBootstrapRefreshesForWorker(applicationContext, reason)

    val bootstrapSweep = NanoflowWidgetBootstrapSweepState()
    val actionListNotifications = NanoflowWidgetActionListNotificationQueue(
      notifyBatch = { ids ->
        NanoflowWidgetReceiver.notifyActionListsDataChanged(appWidgetManager, ids)
      },
    )
    try {
      var persistedNewPushToken = false
      val orchestrator = NanoflowWidgetRefreshOrchestrator(
        refresh = {
          NanoflowWidgetTargetedRefresh.refreshFlow(
            inputData, applicationContext, appWidgetManager, repository, reason, bootstrapSweep,
            enqueueReplayRetry = { id -> NanoflowWidgetReplayWakeWorker.enqueue(applicationContext, id) },
          )
        },
        render = { ticket ->
          val applied = NanoflowWidgetReceiver.renderAndApplyWidget(
            context = applicationContext,
            appWidgetManager = appWidgetManager,
            repository = repository,
            appWidgetId = ticket.appWidgetId,
            partialUpdate = true,
            authoritativeTicket = ticket,
            afterApply = { actionListNotifications.enqueue(ticket.appWidgetId) },
          )
          if (applied) {
            val telemetryState = try { repository.readRefreshTelemetryState(ticket.appWidgetId) } catch (cancelled: CancellationException) { throw cancelled } catch (_: Throwable) { NanoflowWidgetRefreshTelemetryState("unknown", "UNKNOWN") }
            NanoflowWidgetTargetedRefresh.recordTargetSettlement(applicationContext, inputData, ticket)
            ticket.commitIfCurrent { NanoflowWidgetTelemetry.refreshApplied(reason, ticket, telemetryState) }
          }
          applied
        },
        ensureToken = { persistedNewPushToken = ensureFcmTokenPersisted(applicationContext) },
        reportFailure = { stage, error ->
          if (stage != "token" || error !is NanoflowWidgetPushTokenRetryableException) {
            NanoflowSentry.captureUnexpected(error, "widget_refresh_${stage}_failed")
          }
          NanoflowWidgetTelemetry.warn(
            "widget_refresh_failed",
            mapOf("reason" to reason, "stage" to stage),
            error,
          )
        },
      )
      val outcome = bootstrapSweep.settleOrRelease { orchestrator.run() }
      return outcome.also { result ->
        NanoflowWidgetReplayEvidenceExporter.exportAfterWork(applicationContext)
        if (result == androidx.work.ListenableWorker.Result.success()) {
          if (recordGlobalCompletion) NanoflowWidgetRefreshCoalescer.markCompleted(applicationContext)
          clearCompletedPendingBootstrapRefresh(applicationContext, inputData)
          if (persistedNewPushToken) enqueuePushTokenRepair(applicationContext)
          if (consumesGlobalPending) {
            NanoflowWidgetRefreshCoalescer.takePending(applicationContext)?.let {
              enqueueCoalescedFollowUp(applicationContext, it)
            }
          }
        }
      }
    } finally {
      actionListNotifications.close()
    }
  }

  private suspend fun ensureFcmTokenPersisted(context: Context): Boolean {
    if (!BuildConfig.NANOFLOW_FCM_ENABLED) {
      // 未配置 google-services.json 的构建：跳过，避免 FirebaseApp 未初始化时抛异常。
      return false
    }
    val captureGate = NanoflowWidgetFailureCaptureGate(context.getSharedPreferences(PUSH_TOKEN_CAPTURE_PREFERENCES, Context.MODE_PRIVATE))
    return ensureNanoflowWidgetPushTokenForWorker(
      gate = pushTokenAttemptGate,
      tokenProvider = {
        withTimeoutOrNull(FCM_TOKEN_ENSURE_TIMEOUT_MS) {
          com.google.firebase.messaging.FirebaseMessaging.getInstance()
            .token
            .await()
        }
      },
      rememberToken = { token ->
        val persisted = NanoflowWidgetRepository(context).rememberPushToken(token)
        captureGate.reset(PUSH_TOKEN_CAPTURE_PREFIX)
        if (persisted) {
          NanoflowWidgetTelemetry.info(
            "widget_push_token_ensured",
            mapOf("tokenLength" to token.length, "source" to "worker-post-refresh"),
          )
        }
        persisted
      },
      onFailure = { failure ->
        NanoflowWidgetTelemetry.warn(
          "widget_push_token_ensure_failed",
          mapOf(
            "failureCode" to failure.code,
            "firebaseStatus" to failure.firebaseStatus,
            "retryable" to failure.retryable,
          ),
        )
        if (captureGate.tryAcquire("$PUSH_TOKEN_CAPTURE_PREFIX${failure.code}")) {
          NanoflowSentry.captureUnexpected(
            NanoflowWidgetPushTokenFailureException(failure),
            "widget_push_token_${failure.code}",
          )
        }
      },
    )
  }

  companion object {
    private const val UNIQUE_WORK_NAME = "nanoflow-widget-refresh"
    private const val UNIQUE_PUSH_TOKEN_REPAIR_WORK_NAME = "nanoflow-widget-push-token-repair"
    internal const val UNIQUE_PERIODIC_WORK_NAME = "nanoflow-widget-refresh-periodic"
    private const val GATE_READ_COOLDOWN_REFRESH_WORK_PREFIX = "nanoflow-widget-gate-read-cooldown"
    private const val GATE_READ_REAPPEAR_COOLDOWN_MS = 30 * 60 * 1000L
    private const val FCM_TOKEN_ENSURE_TIMEOUT_MS = 2_000L
    private const val FCM_TOKEN_FAILURE_COOLDOWN_MS = 60_000L
    private const val PUSH_TOKEN_CAPTURE_PREFERENCES = "widget.push-token.capture.v1"
    private const val PUSH_TOKEN_CAPTURE_PREFIX = "push-token:"
    private val pushTokenAttemptGate = NanoflowWidgetPushTokenAttemptGate(
      SystemClock::elapsedRealtime, FCM_TOKEN_FAILURE_COOLDOWN_MS,
    )

    fun enqueue(context: Context, reason: String): UUID {
      return enqueueTracked(context, reason).requestId
    }

    internal fun enqueuePushTokenRepair(context: Context) {
      val request = OneTimeWorkRequestBuilder<NanoflowWidgetRefreshWorker>()
        .setInputData(Data.Builder().putString("reason", "push-token-repair").build())
        .build()
      WorkManager.getInstance(context).enqueueUniqueWork(
        UNIQUE_PUSH_TOKEN_REPAIR_WORK_NAME,
        ExistingWorkPolicy.KEEP,
        request,
      )
    }

    internal fun enqueueTracked(context: Context, reason: String): NanoflowWidgetRefreshTrackedEnqueue {
      NanoflowWidgetTelemetry.info("widget_refresh_enqueued", mapOf("reason" to reason))
      NanoflowWidgetRefreshCoalescer.markPending(context, reason)
      val request = OneTimeWorkRequestBuilder<NanoflowWidgetRefreshWorker>()
        .setInputData(Data.Builder().putString("reason", reason).build())
        .build()
      val operation: Operation = WorkManager.getInstance(context).enqueueUniqueWork(
        UNIQUE_WORK_NAME,
        ExistingWorkPolicy.KEEP,
        request,
      )
      return NanoflowWidgetRefreshTrackedEnqueue(request.id, operation)
    }

    internal fun shouldSkipPackageReinflateRefresh(
      hasActiveGlobalRefresh: Boolean,
      lastGlobalRefreshCompletedAtMs: Long,
      freshSinceMs: Long,
    ): Boolean = hasActiveGlobalRefresh || lastGlobalRefreshCompletedAtMs >= freshSinceMs

    internal suspend fun shouldSkipPackageReinflateRefresh(
      context: Context,
      freshSinceMs: Long,
    ): Boolean {
      val completedAtMs = NanoflowWidgetRefreshCoalescer.lastCompletedAt(context)
      if (completedAtMs >= freshSinceMs) return true
      val hasActiveGlobalRefresh = try {
        withContext(Dispatchers.IO) {
          WorkManager.getInstance(context)
            .getWorkInfosForUniqueWork(UNIQUE_WORK_NAME)
            .get()
            .any { info ->
              info.state == WorkInfo.State.ENQUEUED ||
                info.state == WorkInfo.State.RUNNING ||
                info.state == WorkInfo.State.BLOCKED
            }
        }
      } catch (cancelled: CancellationException) {
        throw cancelled
      } catch (_: Throwable) {
        false
      }
      return shouldSkipPackageReinflateRefresh(hasActiveGlobalRefresh, completedAtMs, freshSinceMs)
    }

    private fun enqueueCoalescedFollowUp(context: Context, reason: String) {
      val request = OneTimeWorkRequestBuilder<NanoflowWidgetRefreshWorker>()
        .setInputData(Data.Builder().putString("reason", reason).build())
        .build()
      WorkManager.getInstance(context).enqueueUniqueWork(
        UNIQUE_WORK_NAME,
        ExistingWorkPolicy.APPEND_OR_REPLACE,
        request,
      )
    }

    internal fun focusActionRefreshPolicy(reason: String): ExistingWorkPolicy =
      if (reason == "focus-receipt-confirmed") ExistingWorkPolicy.KEEP else ExistingWorkPolicy.APPEND_OR_REPLACE

    fun enqueueFocusActionRefresh(context: Context, reason: String, appWidgetId: Int, focusSessionId: String?) {
      val sessionId = focusSessionId?.takeIf(::isCanonicalWidgetFocusSession)
      if (sessionId == null) {
        enqueue(context, reason)
        return
      }
      enqueueFocusSessionRefresh(
        context = context,
        reason = reason,
        sessionId = sessionId,
        appWidgetId = appWidgetId,
        policy = focusActionRefreshPolicy(reason),
      )
    }

    fun enqueueFocusHintRefresh(context: Context, reason: String, focusSessionId: String): Operation? =
      NanoflowWidgetPushSignalWorker.enqueue(context, reason, focusSessionId)

    private fun enqueueFocusSessionRefresh(
      context: Context,
      reason: String,
      sessionId: String,
      appWidgetId: Int,
      policy: ExistingWorkPolicy,
    ) {
      NanoflowWidgetTelemetry.info("widget_refresh_enqueued", mapOf("reason" to reason, "appWidgetId" to appWidgetId))
      val request = OneTimeWorkRequestBuilder<NanoflowWidgetRefreshWorker>()
        .setInputData(focusRefreshInput(reason, appWidgetId, sessionId))
        .build()
      WorkManager.getInstance(context).enqueueUniqueWork(
        "$UNIQUE_WORK_NAME-focus-$sessionId",
        policy,
        request,
      )
    }

    private fun focusRefreshInput(reason: String, appWidgetId: Int, focusSessionId: String?): Data =
      Data.Builder().putString("reason", reason).apply {
        if (focusSessionId != null && isCanonicalWidgetFocusSession(focusSessionId)) {
          putString(NanoflowWidgetTargetedRefresh.FOCUS_REFRESH_SESSION_KEY, focusSessionId)
          putInt(NanoflowWidgetTargetedRefresh.FOCUS_REFRESH_ORIGIN_KEY, appWidgetId)
        }
      }.build()

    fun scheduleGateReadCooldownRefresh(
      context: Context,
      appWidgetId: Int,
      delayMs: Long = GATE_READ_REAPPEAR_COOLDOWN_MS,
    ) {
      val request = OneTimeWorkRequestBuilder<NanoflowWidgetRefreshWorker>()
        .setInitialDelay(delayMs.coerceAtLeast(0L), TimeUnit.MILLISECONDS)
        .setInputData(
          Data.Builder()
            .putString("reason", "gate-read-cooldown")
            .build(),
        )
        .build()

      WorkManager.getInstance(context).enqueueUniqueWork(
        GATE_READ_COOLDOWN_REFRESH_WORK_PREFIX,
        ExistingWorkPolicy.KEEP,
        request,
      )
      NanoflowWidgetTelemetry.info(
        "widget_gate_read_cooldown_refresh_scheduled",
        mapOf(
          "appWidgetId" to appWidgetId,
          "delayMs" to delayMs.coerceAtLeast(0L),
        ),
      )
    }

    fun syncPeriodicRefresh(context: Context, enabled: Boolean) {
      NanoflowWidgetTelemetry.info(
        "widget_periodic_refresh_synced",
        mapOf("enabled" to enabled),
      )
      val workManager = WorkManager.getInstance(context)
      if (!enabled) {
        workManager.cancelUniqueWork(UNIQUE_PERIODIC_WORK_NAME)
        return
      }

      val request = PeriodicWorkRequestBuilder<NanoflowWidgetRefreshWorker>(15, TimeUnit.MINUTES)
        .setInitialDelay(15, TimeUnit.MINUTES)
        .setInputData(Data.Builder().putString("reason", "periodic-refresh").build())
        .build()

      workManager.enqueueUniquePeriodicWork(
        UNIQUE_PERIODIC_WORK_NAME,
        ExistingPeriodicWorkPolicy.KEEP,
        request,
      )
    }
  }
}
