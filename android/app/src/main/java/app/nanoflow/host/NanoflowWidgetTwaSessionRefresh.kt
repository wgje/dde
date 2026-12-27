package app.nanoflow.host

import android.content.Context
import androidx.work.ExistingWorkPolicy
import androidx.work.Data
import androidx.work.OneTimeWorkRequest
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.WorkManager
import java.util.concurrent.TimeUnit

internal object NanoflowWidgetTwaSessionRefresh {
  internal const val TWA_SESSION_STARTED_AT_KEY = "twaSessionStartedAtMs"
  internal const val TWA_SESSION_PROBE_AT_KEY = "twaSessionProbeAtMs"
  internal const val TWA_SESSION_DIRTY_EPOCH_KEY = "twaSessionDirtyEpoch"
  internal const val TWA_SESSION_BURST_TAG = "nanoflow-widget-twa-session-burst"
  internal const val TWA_SESSION_BURST_REASON_PREFIX = "twa-session-"
  private const val TWA_SESSION_BURST_PREFS = "nanoflow-widget-twa-session-burst"
  private const val TWA_SESSION_BURST_DIRTY_EPOCH_KEY = "dirty_epoch"
  private const val TWA_SESSION_BURST_WORK_NAME_PREFIX = "nanoflow-widget-twa-session-burst-slot"

  @Volatile private var processDirtyEpoch = 0L

  /** Durable epoch invalidates already-scheduled TWA bursts when a dirty push arrives later. */
  internal fun currentDirtyEpoch(context: Context): Long {
    val stored = context.applicationContext
      .getSharedPreferences(TWA_SESSION_BURST_PREFS, Context.MODE_PRIVATE)
      .getLong(TWA_SESSION_BURST_DIRTY_EPOCH_KEY, 0L)
    return maxOf(stored, processDirtyEpoch)
  }

  internal fun markDirty(context: Context): Long = synchronized(this) {
    val appContext = context.applicationContext
    val prefs = appContext.getSharedPreferences(TWA_SESSION_BURST_PREFS, Context.MODE_PRIVATE)
    val next = maxOf(prefs.getLong(TWA_SESSION_BURST_DIRTY_EPOCH_KEY, 0L), processDirtyEpoch) + 1L
    processDirtyEpoch = next
    if (!prefs.edit().putLong(TWA_SESSION_BURST_DIRTY_EPOCH_KEY, next).commit()) {
      NanoflowWidgetTelemetry.warn("widget_twa_session_dirty_epoch_persist_failed")
    }
    next
  }

  private const val TWA_SESSION_BURST_MIN_INTERVAL_MS = 30_000L
  internal val TWA_SESSION_BURST_DELAYS_SECONDS = longArrayOf(8, 90)
  private const val TWA_SESSION_GLOBAL_REUSE_WINDOW_MS = 60_000L

  fun scheduleBurst(context: Context, reason: String, appWidgetId: Int? = null) {
    if (!NanoflowWidgetReceiver.hasInstalledWidgets(context)) {
      return
    }

    val prefs = context.applicationContext.getSharedPreferences(TWA_SESSION_BURST_PREFS, Context.MODE_PRIVATE)
    val nowMs = System.currentTimeMillis()
    val targetKey = appWidgetId?.toString() ?: "all"
    val scheduleKey = "last_scheduled_at_$targetKey"
    val lastScheduledAt = prefs.getLong(scheduleKey, 0L)
    val elapsedMs = nowMs - lastScheduledAt
    if (lastScheduledAt > 0L && elapsedMs in 0 until TWA_SESSION_BURST_MIN_INTERVAL_MS) {
      NanoflowWidgetTelemetry.info(
        "widget_twa_session_refresh_burst_throttled",
        mapOf(
          "reason" to reason,
          "elapsedMs" to elapsedMs,
          "minIntervalMs" to TWA_SESSION_BURST_MIN_INTERVAL_MS,
        ),
      )
      return
    }
    prefs.edit().putLong(scheduleKey, nowMs).apply()
    val workManager = WorkManager.getInstance(context)
    val requests = buildBurstRequests(
      context, reason, nowMs, TWA_SESSION_BURST_DELAYS_SECONDS, appWidgetId,
    )
    if (requests.isEmpty()) return
    enqueueBurstProbes(workManager, requests)

    NanoflowWidgetTelemetry.info(
      "widget_twa_session_refresh_burst_scheduled",
      mapOf(
        "reason" to reason,
        "delaysSeconds" to TWA_SESSION_BURST_DELAYS_SECONDS.joinToString(","),
      ),
    )
  }


  internal fun enqueueBurstProbes(
    workManager: WorkManager,
    requests: List<OneTimeWorkRequest>,
  ) {
    requests.forEachIndexed { index, request ->
      workManager.enqueueUniqueWork(
        "$TWA_SESSION_BURST_WORK_NAME_PREFIX-${index + 1}",
        ExistingWorkPolicy.REPLACE,
        request,
      )
    }
  }

  internal fun buildBurstRequests(
    context: Context,
    reason: String,
    sessionStartedAtMs: Long,
    delaysSeconds: LongArray,
    appWidgetId: Int? = null,
  ): List<OneTimeWorkRequest> {
    val dirtyEpoch = currentDirtyEpoch(context)
    return delaysSeconds.map { delaySeconds ->
      OneTimeWorkRequestBuilder<NanoflowWidgetRefreshWorker>()
        .setInitialDelay(delaySeconds, TimeUnit.SECONDS)
        .addTag(TWA_SESSION_BURST_TAG)
        .setInputData(
          buildInput(
            reason = "$reason-${delaySeconds}s",
            sessionStartedAtMs = sessionStartedAtMs,
            dirtyEpoch = dirtyEpoch,
            probeAtMs = sessionStartedAtMs + TimeUnit.SECONDS.toMillis(delaySeconds),
            appWidgetId = appWidgetId,
          ),
        )
        .build()
    }
  }

  internal fun buildInput(
    reason: String,
    sessionStartedAtMs: Long,
    dirtyEpoch: Long,
    probeAtMs: Long = 0L,
    appWidgetId: Int? = null,
  ): Data = Data.Builder()
    .putString("reason", reason)
    .putLong(TWA_SESSION_STARTED_AT_KEY, sessionStartedAtMs)
    .putLong(TWA_SESSION_PROBE_AT_KEY, probeAtMs)
    .putLong(TWA_SESSION_DIRTY_EPOCH_KEY, dirtyEpoch)
    .apply {
      appWidgetId?.let { putInt(NanoflowWidgetTargetedRefresh.TARGET_APP_WIDGET_ID_KEY, it) }
    }
    .build()

  /**
   * A pull that settled at or after the scheduled probe covers the same check.
   * Push registration alone does not establish that later updates have arrived.
   */
  internal fun shouldSkip(
    reason: String,
    sessionStartedAtMs: Long,
    scheduledDirtyEpoch: Long,
    currentDirtyEpoch: Long,
    summaryUpdatedAtMs: Long?,
    sourceState: String,
    fallbackProbeAtMs: Long? = null,
  ): Boolean =
    isBurstReason(reason) &&
      sessionStartedAtMs > 0L &&
      scheduledDirtyEpoch == currentDirtyEpoch &&
      summaryUpdatedAtMs != null &&
      (fallbackProbeAtMs == null || fallbackProbeAtMs >= sessionStartedAtMs) &&
      summaryUpdatedAtMs >= (fallbackProbeAtMs ?: sessionStartedAtMs) &&
      sourceState == "cloud-confirmed"

  internal fun isBurstReason(reason: String): Boolean =
    reason.startsWith(TWA_SESSION_BURST_REASON_PREFIX)

  internal fun shouldSkipAfterGlobalRefresh(
    probeAtMs: Long,
    lastGlobalRefreshCompletedAtMs: Long,
  ): Boolean = probeAtMs > 0L && lastGlobalRefreshCompletedAtMs > 0L &&
    lastGlobalRefreshCompletedAtMs >= probeAtMs - TWA_SESSION_GLOBAL_REUSE_WINDOW_MS

  internal suspend fun refreshIfCurrentSession(
    inputData: Data,
    context: Context,
    repository: NanoflowWidgetRepository,
    reason: String,
    appWidgetId: Int,
    store: NanoflowWidgetStore = NanoflowWidgetStore(context.applicationContext),
  ): NanoflowWidgetAuthoritativeRefreshTicket? {
    if (!isBurstReason(reason)) return repository.refreshWidget(appWidgetId)
    val sessionStartedAtMs = inputData.getLong(TWA_SESSION_STARTED_AT_KEY, 0L)
    val scheduledDirtyEpoch = inputData.getLong(TWA_SESSION_DIRTY_EPOCH_KEY, Long.MIN_VALUE)
    val currentDirtyEpoch = currentDirtyEpoch(context)
    // A stale cloud summary must never suppress the explicit recovery surface.
    if (store.ownerRecoveryRequired(appWidgetId)) return repository.refreshWidget(appWidgetId)
    val summaryUpdatedAtMs = store.readSummaryUpdatedAt(appWidgetId)
    val summary = store.readSummary(appWidgetId)
    if (store.readSummaryUpdatedAt(appWidgetId) != summaryUpdatedAtMs) {
      return repository.refreshWidget(appWidgetId)
    }
    val sourceState = summary?.sourceState.orEmpty()
    val fallbackProbeAtMs = inputData.getLong(TWA_SESSION_PROBE_AT_KEY, 0L)
    if (shouldSkip(
        reason = reason,
        sessionStartedAtMs = sessionStartedAtMs,
        scheduledDirtyEpoch = scheduledDirtyEpoch,
        currentDirtyEpoch = currentDirtyEpoch,
        summaryUpdatedAtMs = summaryUpdatedAtMs,
        sourceState = sourceState,
        fallbackProbeAtMs = fallbackProbeAtMs,
      )
    ) {
      NanoflowWidgetTelemetry.info(
        "widget_twa_session_refresh_skipped_fresh",
        mapOf(
          "reason" to reason,
          "appWidgetId" to appWidgetId,
          "summaryUpdatedAtMs" to summaryUpdatedAtMs,
          "sessionStartedAtMs" to sessionStartedAtMs,
        ),
      )
      return null
    }
    return repository.refreshWidget(appWidgetId)
  }
}
