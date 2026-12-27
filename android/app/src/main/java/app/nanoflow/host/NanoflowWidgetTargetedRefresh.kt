package app.nanoflow.host

import android.app.PendingIntent
import android.appwidget.AppWidgetManager
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import androidx.work.BackoffPolicy
import androidx.work.Data
import androidx.work.ListenableWorker
import androidx.work.ExistingWorkPolicy
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.Operation
import androidx.work.OutOfQuotaPolicy
import androidx.work.WorkInfo
import androidx.work.WorkManager
import java.util.UUID
import java.util.concurrent.Executor
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.emptyFlow
import kotlinx.coroutines.flow.flow
import kotlinx.coroutines.joinAll
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext

/**
 * Per-run bootstrap batch state shared between the follow-up flow and the worker that executes it.
 * Settlement is applied only when the worker's final outcome is success and no other worker holds
 * the claim; a failed or deferred attempt releases the claim so the batch is never starved.
 */
internal class NanoflowWidgetBootstrapSweepState {
  internal var claim: NanoflowWidgetBootstrapBatchClaim? = null
  internal var deferred: Boolean = false
  private var resolved = false

  fun complete(outcome: NanoflowWidgetRefreshOutcome): ListenableWorker.Result {
    val owned = claim
    claim = null
    resolved = true
    if (outcome == NanoflowWidgetRefreshOutcome.SUCCESS && !deferred) {
      owned?.settle()
      return ListenableWorker.Result.success()
    }
    owned?.release()
    return ListenableWorker.Result.retry()
  }

  /** Runs the sweep and always releases the claim when cancellation or an error skips [complete]. */
  suspend fun settleOrRelease(run: suspend () -> NanoflowWidgetRefreshOutcome): ListenableWorker.Result =
    try {
      complete(run())
    } finally {
      releaseIfUnresolved()
    }

  fun releaseIfUnresolved() {
    if (resolved) return
    val owned = claim ?: return
    claim = null
    resolved = true
    owned.release()
  }
}

/**
 * Refresh path for the exact widget named by an accepted bootstrap callback.
 *
 * The callback names its host widget, so the newly bound card can render without
 * waiting for the global refresh to walk every sibling instance in series.
 */
/** A WorkInfo projection used to fence pending bootstrap recovery to one exact binding generation. */
internal data class NanoflowWidgetTargetedWorkEvidence(
  val id: UUID,
  val state: WorkInfo.State,
  val appWidgetId: Int?,
  val bindingGeneration: Int?,
  val settled: Boolean = false,
)

internal enum class PendingBootstrapRefreshRecovery {
  ClearMarker,
  KeepWaiting,
  EnqueueReplacement,
}

private val activeWorkStates = setOf(
  WorkInfo.State.ENQUEUED,
  WorkInfo.State.RUNNING,
  WorkInfo.State.BLOCKED,
)

/**
 * A marker may only be cleared by work proving its exact binding generation. A successful work
 * from an older generation, even under the same per-widget unique chain, is not completion evidence.
 */
internal fun decidePendingBootstrapRefreshRecovery(
  marker: NanoflowWidgetPendingBootstrapRefresh,
  expectedWorkId: UUID?,
  evidence: List<NanoflowWidgetTargetedWorkEvidence>,
): PendingBootstrapRefreshRecovery {
  val currentGeneration = evidence.filter {
    it.appWidgetId == marker.appWidgetId && it.bindingGeneration == marker.bindingGeneration
  }
  val exact = expectedWorkId?.let { expected -> currentGeneration.firstOrNull { it.id == expected } }
  if (currentGeneration.any { it.state == WorkInfo.State.SUCCEEDED && it.settled }) {
    return PendingBootstrapRefreshRecovery.ClearMarker
  }
  if (exact != null && exact.state in activeWorkStates) {
    return PendingBootstrapRefreshRecovery.KeepWaiting
  }
  if (currentGeneration.any { it.state in activeWorkStates }) {
    return PendingBootstrapRefreshRecovery.KeepWaiting
  }
  return PendingBootstrapRefreshRecovery.EnqueueReplacement
}

private fun targetWorkAppWidgetId(info: WorkInfo): Int? =
  info.tags.firstNotNullOfOrNull { tag ->
    tag.removePrefix(NanoflowWidgetTargetedRefresh.TARGET_WORK_TAG_PREFIX).toIntOrNull()
      ?.takeIf { tag.startsWith(NanoflowWidgetTargetedRefresh.TARGET_WORK_TAG_PREFIX) }
  }

private fun toPendingRefreshEvidence(info: WorkInfo, settled: Boolean): NanoflowWidgetTargetedWorkEvidence {
  val appWidgetId = targetWorkAppWidgetId(info)
  val bindingGeneration = info.tags.firstNotNullOfOrNull { tag ->
    tag.removePrefix(NanoflowWidgetTargetedRefresh.GENERATION_TAG_PREFIX).toIntOrNull()
      ?.takeIf { tag.startsWith(NanoflowWidgetTargetedRefresh.GENERATION_TAG_PREFIX) && it > 0 }
  }
  return NanoflowWidgetTargetedWorkEvidence(
    id = info.id,
    state = info.state,
    appWidgetId = appWidgetId,
    bindingGeneration = bindingGeneration,
    settled = settled,
  )
}

internal object NanoflowWidgetTargetedRefresh {
  internal const val TARGET_APP_WIDGET_ID_KEY = "targetAppWidgetId"
  internal const val FOCUS_REFRESH_SESSION_KEY = "focusRefreshSessionId"
  internal const val FOCUS_REFRESH_ORIGIN_KEY = "focusRefreshOriginWidgetId"
  internal const val TARGET_WORK_ID_KEY = "targetWorkId"
  internal const val BOOTSTRAP_EVIDENCE_PROTOCOL_KEY = "bootstrapEvidenceProtocol"
  internal const val BOOTSTRAP_EVIDENCE_PROTOCOL_VERSION = 2
  internal const val BOOTSTRAP_FOLLOW_UP_TAG = "nanoflow-widget-refresh-bootstrap-followup"
  internal const val BOOTSTRAP_CLAIM_OWNER_KEY = "bootstrapClaimOwner"
  internal const val PENDING_REFRESH_GENERATION_KEY = "pendingRefreshGeneration"
  internal const val TARGET_WORK_TAG_PREFIX = "nanoflow-widget-refresh-target-widget-"
  internal const val GENERATION_TAG_PREFIX = "nanoflow-widget-refresh-generation-"
  private const val WORK_PREFIX = "nanoflow-widget-refresh-target"
  private const val BOOTSTRAP_FOLLOW_UP_DEBOUNCE_MS = 2_000L
  private val directExecutor = Executor { command -> command.run() }
  private val globalTwaSweepMutex = Mutex()
  private const val REFRESH_FETCH_CONCURRENCY = 4

  /**
   * Records durable exclusion evidence, schedules the exact targeted refresh, then one debounced
   * follow-up. Evidence is committed before the external WorkManager transaction; an asynchronous
   * enqueue failure removes exactly that evidence and leaves a durable fallback marker, and every
   * sweep also drops evidence whose work id has no provable WorkInfo.
   *
   * The binding transaction also writes a durable pending-refresh marker. Recovery schedules any
   * marker whose exact targeted work is absent, and the marker is cleared only after that work
   * succeeds. A process crash between binding commit and enqueue therefore cannot drop the refresh.
   */
  fun enqueueAcceptedBootstrapRefresh(
    context: Context,
    appWidgetId: Int?,
    bindingGeneration: Int? = null,
  ): UUID? {
    val store = NanoflowWidgetBootstrapExclusions(context)
    if (appWidgetId == null) {
      requestFallback(store, appWidgetId = null)
      runCatching { enqueueBootstrapFollowUp(context) }
      return null
    }
    val targetedWorkId = UUID.randomUUID()
    if (!store.record(appWidgetId, targetedWorkId)) {
      NanoflowWidgetTelemetry.warn(
        "widget_bootstrap_exclusion_record_failed",
        mapOf("appWidgetId" to appWidgetId),
      )
      requestFallback(store, appWidgetId = appWidgetId)
    }
    val operation = runCatching {
      enqueueTargeted(context, appWidgetId, targetedWorkId, bindingGeneration)
    }
      .onFailure { error ->
        store.removeWork(appWidgetId, targetedWorkId)
        requestFallback(store, appWidgetId = appWidgetId)
        NanoflowWidgetTelemetry.warn(
          "widget_bootstrap_targeted_enqueue_failed",
          mapOf("appWidgetId" to appWidgetId),
          error,
        )
      }
      .getOrNull()
    operation?.observeEnqueueFailure(store, appWidgetId, targetedWorkId)
    runCatching { enqueueBootstrapFollowUp(context) }
      .onSuccess {
        NanoflowWidgetTelemetry.info(
          "widget_bootstrap_followup_submitted",
          mapOf("appWidgetId" to appWidgetId),
        )
      }
      .onFailure { error ->
        NanoflowWidgetTelemetry.warn(
          "widget_bootstrap_followup_enqueue_failed",
          mapOf("appWidgetId" to appWidgetId),
          error,
        )
      }
    return targetedWorkId.takeIf { operation != null }
  }

  /**
   * Re-arms bootstrap refreshes whose binding committed but whose targeted enqueue never landed.
   * Called from process attach and periodic refresh; successful work clears its marker in the worker.
   */
  suspend fun recoverPendingBootstrapRefreshes(context: Context) {
    val pending = NanoflowWidgetPendingBootstrapRefreshStore(context)
    for (marker in pending.readAll()) {
      if (!NanoflowWidgetReceiver.hasInstalledWidgets(context, marker.appWidgetId)) {
        pending.clear(marker)
        continue
      }
      val expectedWorkId = NanoflowWidgetBootstrapExclusions(context)
        .snapshot()
        .entries
        .firstOrNull { it.appWidgetId == marker.appWidgetId }
        ?.targetedWorkId
      val states = runCatching {
        withContext(Dispatchers.IO) {
          WorkManager.getInstance(context).getWorkInfosForUniqueWork(targetWorkName(marker.appWidgetId)).get()
        }
      }.getOrNull()
      val settlements = NanoflowWidgetTargetSettlementStore(context)
      val evidence = states?.map { info ->
        val appWidgetId = targetWorkAppWidgetId(info)
        val settled = appWidgetId?.let {
          settlements.isAuthoritativeSettled(it, marker.bindingGeneration, info.id)
        } == true
        toPendingRefreshEvidence(info, settled)
      }
      val decision = evidence?.let {
        decidePendingBootstrapRefreshRecovery(
          marker = marker,
          expectedWorkId = expectedWorkId,
          evidence = it,
        )
      } ?: PendingBootstrapRefreshRecovery.EnqueueReplacement
      when (decision) {
        PendingBootstrapRefreshRecovery.ClearMarker ->
          pending.clear(marker)
        PendingBootstrapRefreshRecovery.KeepWaiting -> Unit
        PendingBootstrapRefreshRecovery.EnqueueReplacement ->
          enqueueAcceptedBootstrapRefresh(context, marker.appWidgetId, marker.bindingGeneration)
      }
    }
  }

  /** Periodic refresh is the durable fallback when no Activity attach occurs after a crash. */
  suspend fun recoverPendingBootstrapRefreshesIfPeriodic(context: Context, reason: String) {
    if (reason != "periodic-refresh") return
    runCatching { recoverPendingBootstrapRefreshes(context) }
      .onFailure { error ->
        NanoflowWidgetTelemetry.warn(
          "widget_bootstrap_pending_recovery_failed",
          mapOf("reason" to reason),
          error,
        )
      }
  }

  private fun requestFallback(store: NanoflowWidgetBootstrapExclusions, appWidgetId: Int?) {
    if (store.requestFallback()) return
    NanoflowWidgetTelemetry.warn(
      "widget_bootstrap_fallback_record_failed",
      mapOf("appWidgetId" to appWidgetId),
    )
  }

  private fun Operation.observeEnqueueFailure(
    store: NanoflowWidgetBootstrapExclusions,
    appWidgetId: Int,
    targetedWorkId: UUID,
  ) {
    runCatching {
      result.addListener({
        val outcome = runCatching { result.get() }.getOrNull()
        if (outcome is Operation.State.SUCCESS) return@addListener
        store.removeWork(appWidgetId, targetedWorkId)
        requestFallback(store, appWidgetId = appWidgetId)
        NanoflowWidgetTelemetry.warn(
          "widget_bootstrap_targeted_enqueue_failed",
          mapOf("appWidgetId" to appWidgetId),
        )
      }, directExecutor)
    }.onFailure { error ->
      NanoflowWidgetTelemetry.warn(
        "widget_bootstrap_enqueue_observer_failed",
        mapOf("appWidgetId" to appWidgetId),
        error,
      )
    }
  }

  /**
   * Enqueues one independent debounced follow-up per accepted callback.
   *
   * Each work carries the evidence protocol version, so an upgraded app can tell it apart from a
   * legacy follow-up that predates the durable batch. Independent works avoid the APPEND coupling
   * where a cancelled or failed prerequisite also cancels its dependents; overlapping callbacks
   * coalesce because the first run settles the batch and later runs find it consumed.
   */
  fun enqueueBootstrapFollowUp(context: Context): UUID {
    val request = OneTimeWorkRequestBuilder<NanoflowWidgetRefreshWorker>()
      .setInitialDelay(BOOTSTRAP_FOLLOW_UP_DEBOUNCE_MS, TimeUnit.MILLISECONDS)
      .setBackoffCriteria(BackoffPolicy.LINEAR, 15, TimeUnit.SECONDS)
      .addTag(BOOTSTRAP_FOLLOW_UP_TAG)
      .setInputData(
        Data.Builder()
          .putString("reason", "bootstrap-callback-followup")
          .putInt(BOOTSTRAP_EVIDENCE_PROTOCOL_KEY, BOOTSTRAP_EVIDENCE_PROTOCOL_VERSION)
          .putString(BOOTSTRAP_CLAIM_OWNER_KEY, UUID.randomUUID().toString())
          .build(),
      )
      .build()
    WorkManager.getInstance(context).enqueue(request)
    return request.id
  }

  /**
   * One-shot work under a per-widget unique name, independent of the global refresh chain.
   *
   * A repeated callback for the same widget appends a later run instead of cancelling a running
   * one, so a post-rebind run is guaranteed and no stale cancellation can clear the new binding.
   * Publication stays fenced by the binding-epoch ticket.
   */
  internal suspend fun recordTargetSettlement(
    context: Context,
    inputData: Data,
    ticket: NanoflowWidgetAuthoritativeRefreshTicket,
  ) {
    val appWidgetId = inputData.getInt(TARGET_APP_WIDGET_ID_KEY, AppWidgetManager.INVALID_APPWIDGET_ID)
    val generation = inputData.getInt(PENDING_REFRESH_GENERATION_KEY, 0)
    val workId = inputData.getString(TARGET_WORK_ID_KEY)?.let {
      runCatching { UUID.fromString(it) }.getOrNull()
    } ?: return
    if (appWidgetId != ticket.appWidgetId || generation <= 0 || ticket.owner?.bindingGeneration != generation) return
    NanoflowWidgetTargetSettlementStore(context).record(
      appWidgetId,
      generation,
      workId,
      ticket.completionQuality,
      ticket.bindingEpoch,
    )
  }

  private fun enqueueTargeted(
    context: Context,
    appWidgetId: Int,
    targetedWorkId: UUID,
    bindingGeneration: Int?,
  ): Operation {
    NanoflowWidgetTelemetry.info(
      "widget_refresh_targeted_enqueued",
      mapOf("reason" to "bootstrap-callback-target", "appWidgetId" to appWidgetId),
    )
    val request = refreshRequest(interactive = true)
      .setId(targetedWorkId)
      .addTag("$TARGET_WORK_TAG_PREFIX$appWidgetId")
      .apply {
        bindingGeneration?.takeIf { it > 0 }?.let { addTag("$GENERATION_TAG_PREFIX$it") }
      }
      .setInputData(
        Data.Builder()
          .putString("reason", "bootstrap-callback-target")
          .putInt(TARGET_APP_WIDGET_ID_KEY, appWidgetId)
          .putString(TARGET_WORK_ID_KEY, targetedWorkId.toString())
          .apply {
            bindingGeneration?.takeIf { it > 0 }?.let {
              putInt(PENDING_REFRESH_GENERATION_KEY, it)
            }
          }
          .build(),
      )
      .build()
    return WorkManager.getInstance(context).enqueueUniqueWork(
      targetWorkName(appWidgetId),
      ExistingWorkPolicy.APPEND_OR_REPLACE,
      request,
    )
  }

  internal fun manualRefreshPendingIntent(context: Context, appWidgetId: Int): PendingIntent {
    val intent = Intent(context, NanoflowWidgetReceiver::class.java).apply {
      action = NanoflowWidgetReceiver.ACTION_CLICK_ITEM
      data = Uri.parse("nanoflow://widget/refresh/$appWidgetId")
      putExtra(NanoflowWidgetReceiver.EXTRA_APP_WIDGET_ID, appWidgetId)
      putExtra(NanoflowWidgetReceiver.EXTRA_ITEM_TYPE, NanoflowWidgetActionFactory.ITEM_TYPE_REFRESH)
    }
    return PendingIntent.getBroadcast(context, appWidgetId, intent, PendingIntent.FLAG_IMMUTABLE)
  }

  internal fun enqueueManualRefresh(
    context: Context,
    reason: String,
    appWidgetId: Int,
  ): NanoflowWidgetRefreshTrackedEnqueue {
    val replacesSelection = reason == "widget-focus-selection"
    val data = Data.Builder().putString("reason", reason).putInt(TARGET_APP_WIDGET_ID_KEY, appWidgetId)
    val request = refreshRequest(interactive = replacesSelection)
      .setInputData(data.build())
      .build()
    val operation = WorkManager.getInstance(context).enqueueUniqueWork(
      "nanoflow-widget-refresh-click-$appWidgetId",
      if (replacesSelection) ExistingWorkPolicy.REPLACE else ExistingWorkPolicy.KEEP,
      request,
    )
    NanoflowWidgetTelemetry.info("widget_refresh_enqueued", mapOf("reason" to reason, "appWidgetId" to appWidgetId))
    return NanoflowWidgetRefreshTrackedEnqueue(request.id, operation)
  }

  private fun refreshRequest(interactive: Boolean) =
    OneTimeWorkRequestBuilder<NanoflowWidgetRefreshWorker>().apply {
      if (interactive && Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
        setExpedited(OutOfQuotaPolicy.RUN_AS_NON_EXPEDITED_WORK_REQUEST)
      }
    }

  internal fun targetWorkName(appWidgetId: Int): String = "$WORK_PREFIX-$appWidgetId"

  internal fun targetSettlementQuality(summary: WidgetSummaryResponse?): NanoflowWidgetTargetSettlementQuality =
    if (summary?.sourceState == "cloud-confirmed" &&
      summary.trustState != "untrusted" && summary.trustState != "auth-required"
    ) {
      NanoflowWidgetTargetSettlementQuality.AUTHORITATIVE
    } else {
      NanoflowWidgetTargetSettlementQuality.DEGRADED
    }

  fun refreshFlow(
    inputData: Data,
    context: Context,
    appWidgetManager: AppWidgetManager,
    repository: NanoflowWidgetRepository,
    reason: String,
    sweep: NanoflowWidgetBootstrapSweepState,
  ): Flow<NanoflowWidgetAuthoritativeRefreshTicket> = refreshFlow(
    inputData = inputData,
    context = context,
    appWidgetManager = appWidgetManager,
    repository = repository,
    reason = reason,
    onBootstrapSweep = { claim -> sweep.claim = claim },
    onBootstrapDeferred = { sweep.deferred = true },
  )

  /**
   * Targeted flow for one callback-named widget; the shared sweep otherwise.
   * A stale or invalid id resolves to an empty flow so the worker settles instead of retrying.
   */
  fun refreshFlow(
    inputData: Data,
    context: Context,
    appWidgetManager: AppWidgetManager,
    repository: NanoflowWidgetRepository,
    reason: String,
    onBootstrapSweep: (NanoflowWidgetBootstrapBatchClaim) -> Unit = {},
    onBootstrapDeferred: () -> Unit = {},
  ): Flow<NanoflowWidgetAuthoritativeRefreshTicket> {
    if (!inputData.keyValueMap.containsKey(TARGET_APP_WIDGET_ID_KEY)) {
      return flow {
        if (reason == "periodic-refresh") {
          NanoflowWidgetGateReplayWorker.reschedulePending(context)
          NanoflowWidgetFocusReplayWorker.reschedulePending(context)
        }
        val protocol = inputData.getInt(BOOTSTRAP_EVIDENCE_PROTOCOL_KEY, 0)
        val componentName = ComponentName(context, NanoflowWidgetReceiver::class.java)
        val installed = appWidgetManager.getAppWidgetIds(componentName)
        if (protocol != BOOTSTRAP_EVIDENCE_PROTOCOL_VERSION) {
          // Legacy follows and every periodic/manual pass stay a plain full sweep and never
          // read or clear the durable bootstrap batch.
          val isTwaBurst = NanoflowWidgetTwaSessionRefresh.isBurstReason(reason)
          suspend fun refreshSweep() {
            val focusSessionId = inputData.getString(FOCUS_REFRESH_SESSION_KEY)?.takeIf(::isCanonicalWidgetFocusSession)
            val deadlineMs = inputData.getLong(NanoflowWidgetFocusWaitRefresh.DEADLINE_MS_KEY, 0L).takeIf { it > 0L }
            val refreshOrder = when {
              focusSessionId != null -> NanoflowWidgetStore(context).focusActionRefreshOrder(
                installed,
                inputData.getInt(FOCUS_REFRESH_ORIGIN_KEY, AppWidgetManager.INVALID_APPWIDGET_ID),
                focusSessionId,
                deadlineMs,
              )
              deadlineMs != null -> intArrayOf()
              reason == "periodic-refresh" || isTwaBurst -> NanoflowWidgetStore(context).focusFirstRefreshOrder(installed)
              else -> installed
            }
            val dueWait = if (deadlineMs != null && focusSessionId != null)
              NanoflowWidgetFocusWaitRefresh.Deadline(focusSessionId, deadlineMs) else null
            refreshInOrder(refreshOrder.toList()) { appWidgetId ->
              if (dueWait == null) {
                NanoflowWidgetTwaSessionRefresh.refreshIfCurrentSession(inputData, context, repository, reason, appWidgetId)
              } else {
                repository.refreshWidget(appWidgetId, dueWait)
              }
            }.collect { emit(it) }
          }
          if (isTwaBurst) {
            // Older sweeps can outlive the next probe's scheduled delay. Recheck freshness
            // after acquiring the lock so a completed pull can satisfy queued probes.
            globalTwaSweepMutex.withLock { refreshSweep() }
          } else {
            refreshSweep()
          }
          return@flow
        }
        val store = NanoflowWidgetBootstrapExclusions(context)
        val ownerToken = inputData.getString(BOOTSTRAP_CLAIM_OWNER_KEY)
          ?.let { raw -> runCatching { UUID.fromString(raw) }.getOrNull() }
          ?: UUID.randomUUID()
        when (val claimResult = store.claim(ownerToken)) {
          is NanoflowWidgetBootstrapClaimResult.NothingPending -> Unit
          is NanoflowWidgetBootstrapClaimResult.HeldByAnother -> onBootstrapDeferred()
          is NanoflowWidgetBootstrapClaimResult.ClaimNotPersisted -> {
            NanoflowWidgetTelemetry.warn("widget_bootstrap_claim_not_persisted")
            onBootstrapDeferred()
          }
          is NanoflowWidgetBootstrapClaimResult.Claimed -> {
            val claim = claimResult.claim
            // Register before the first emission so cancellation or a throw can still release it.
            onBootstrapSweep(claim)
            val settlements = NanoflowWidgetTargetSettlementStore(context)
            val excluded = resolveBootstrapExclusions(
              claim.snapshot.entries,
              stateOf = { workId -> readTargetedWorkState(context, workId) },
              settledOf = { appWidgetId, workId -> settlements.isAuthoritativeSettled(appWidgetId, workId) },
            )
            refreshInOrder(installed.filterNot { it in excluded }) { appWidgetId ->
              NanoflowWidgetTwaSessionRefresh.refreshIfCurrentSession(inputData, context, repository, reason, appWidgetId)
            }.collect { emit(it) }
          }
        }
      }
    }

    val requested = inputData.getInt(TARGET_APP_WIDGET_ID_KEY, AppWidgetManager.INVALID_APPWIDGET_ID)
    val installed = appWidgetManager.getAppWidgetIds(
      ComponentName(context, NanoflowWidgetReceiver::class.java),
    )
    if (resolveTargetAppWidgetId(requested, installed) == null) {
      NanoflowWidgetTelemetry.warn(
        "widget_refresh_target_skipped",
        mapOf("reason" to reason, "appWidgetId" to requested),
      )
      return emptyFlow()
    }
    return flow {
      if (reason == "widget-click-refresh") NanoflowWidgetFocusReplayWorker.reschedulePending(context, manualWake = true)
      NanoflowWidgetTwaSessionRefresh.refreshIfCurrentSession(inputData, context, repository, reason, requested)?.let { emit(it) }
    }
  }


  /**
   * Fetch a device's widgets with a fixed priority-order worker pool while emitting in order. A
   * single widget failure is retained for the final RETRY outcome without cancelling healthy
   * siblings or suppressing their publication.
   */
  internal fun <T> refreshInOrder(
    appWidgetIds: List<Int>,
    load: suspend (Int) -> T?,
  ): Flow<T> = flow {
    if (appWidgetIds.isEmpty()) return@flow
    val work = Channel<Int>(Channel.UNLIMITED)
    appWidgetIds.indices.forEach { index -> check(work.trySend(index).isSuccess) }
    work.close()
    val results = Channel<Pair<Int, Result<T?>>>(Channel.UNLIMITED)
    coroutineScope {
      val workers = List(minOf(REFRESH_FETCH_CONCURRENCY, appWidgetIds.size)) {
        launch(Dispatchers.IO) {
          for (index in work) {
            val outcome = try {
              Result.success(load(appWidgetIds[index]))
            } catch (cancelled: CancellationException) {
              throw cancelled
            } catch (error: Throwable) {
              Result.failure(error)
            }
            results.send(index to outcome)
          }
        }
      }
      launch {
        workers.joinAll()
        results.close()
      }
      val pending = arrayOfNulls<Result<T?>>(appWidgetIds.size)
      var nextIndex = 0
      var firstFailure: Throwable? = null
      for ((index, outcome) in results) {
        pending[index] = outcome
        while (nextIndex < pending.size && pending[nextIndex] != null) {
          val completed = pending[nextIndex]!!
          pending[nextIndex] = null
          completed.onSuccess { value -> value?.let { emit(it) } }
          completed.onFailure { error -> if (firstFailure == null) firstFailure = error }
          nextIndex += 1
        }
      }
      firstFailure?.let { throw it }
    }
  }

  /**
   * Union of widgets whose exact targeted work is provably still scheduled, running, blocked, or
   * already succeeded. Missing, failed, or cancelled work falls back into the sweep so a fresh
   * binding cannot be skipped.
   */
  internal suspend fun resolveBootstrapExclusions(
    entries: List<NanoflowWidgetBootstrapExclusion>,
    stateOf: suspend (UUID) -> WorkInfo.State?,
    settledOf: suspend (Int, UUID) -> Boolean,
  ): Set<Int> {
    val excluded = mutableSetOf<Int>()
    for (entry in entries) {
      val state = stateOf(entry.targetedWorkId)
      val settled = state == WorkInfo.State.SUCCEEDED && settledOf(entry.appWidgetId, entry.targetedWorkId)
      if (shouldHonorBootstrapExclusion(state, settled)) {
        excluded += entry.appWidgetId
      }
    }
    return excluded
  }

  /** Sufficient evidence that the targeted pass is scheduled, running, blocked, or durably settled. */
  internal fun shouldHonorBootstrapExclusion(state: WorkInfo.State?, settled: Boolean = false): Boolean = when (state) {
    WorkInfo.State.ENQUEUED, WorkInfo.State.RUNNING, WorkInfo.State.BLOCKED -> true
    WorkInfo.State.SUCCEEDED -> settled
    else -> false
  }

  private suspend fun readTargetedWorkState(context: Context, targetedWorkId: UUID): WorkInfo.State? = try {
    withContext(Dispatchers.IO) {
      WorkManager.getInstance(context).getWorkInfoById(targetedWorkId).get()?.state
    }
  } catch (error: CancellationException) {
    throw error
  } catch (_: Throwable) {
    null
  }

  /** Returns [requested] only while that exact id is still an installed host widget. */
  internal fun resolveTargetAppWidgetId(requested: Int, installed: IntArray): Int? =
    requested.takeIf { it != AppWidgetManager.INVALID_APPWIDGET_ID && installed.contains(it) }
}
