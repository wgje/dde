package app.nanoflow.host

import android.content.Context
import androidx.work.Data
import androidx.work.OneTimeWorkRequest
import androidx.work.OneTimeWorkRequestBuilder
import java.util.concurrent.TimeUnit

internal object NanoflowWidgetTwaSessionRefresh {
  internal const val TWA_SESSION_STARTED_AT_KEY = "twaSessionStartedAtMs"
  internal const val TWA_SESSION_DIRTY_EPOCH_KEY = "twaSessionDirtyEpoch"
  internal const val TWA_SESSION_BURST_TAG = "nanoflow-widget-twa-session-burst"
  internal const val TWA_SESSION_BURST_REASON_PREFIX = "twa-session-"
  private const val TWA_SESSION_BURST_PREFS = "nanoflow-widget-twa-session-burst"
  private const val TWA_SESSION_BURST_DIRTY_EPOCH_KEY = "dirty_epoch"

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

  internal fun buildBurstRequests(
    context: Context,
    reason: String,
    sessionStartedAtMs: Long,
    delaysSeconds: LongArray,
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
          ),
        )
        .build()
    }
  }

  internal fun buildInput(
    reason: String,
    sessionStartedAtMs: Long,
    dirtyEpoch: Long,
  ): Data = Data.Builder()
    .putString("reason", reason)
    .putLong(TWA_SESSION_STARTED_AT_KEY, sessionStartedAtMs)
    .putLong(TWA_SESSION_DIRTY_EPOCH_KEY, dirtyEpoch)
    .build()

  /**
   * Skips a TWA session burst only when the same binding already committed a cloud-confirmed
   * summary after this session started and no dirty push arrived since the burst was scheduled.
   * Missing evidence, generation changes, pending local projections and every non-TWA reason
   * keep the normal refresh path.
   */
  internal fun shouldSkip(
    reason: String,
    sessionStartedAtMs: Long,
    scheduledDirtyEpoch: Long,
    currentDirtyEpoch: Long,
    summaryUpdatedAtMs: Long?,
    sourceState: String,
  ): Boolean =
    isBurstReason(reason) &&
      sessionStartedAtMs > 0L &&
      scheduledDirtyEpoch == currentDirtyEpoch &&
      summaryUpdatedAtMs != null &&
      summaryUpdatedAtMs >= sessionStartedAtMs &&
      sourceState == "cloud-confirmed"

  internal fun isBurstReason(reason: String): Boolean =
    reason.startsWith(TWA_SESSION_BURST_REASON_PREFIX)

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
    if (shouldSkip(
        reason = reason,
        sessionStartedAtMs = sessionStartedAtMs,
        scheduledDirtyEpoch = scheduledDirtyEpoch,
        currentDirtyEpoch = currentDirtyEpoch,
        summaryUpdatedAtMs = summaryUpdatedAtMs,
        sourceState = sourceState,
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
