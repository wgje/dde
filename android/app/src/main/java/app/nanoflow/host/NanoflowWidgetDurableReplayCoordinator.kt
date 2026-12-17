package app.nanoflow.host

import android.appwidget.AppWidgetManager
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.os.SystemClock
import android.widget.Toast
import androidx.work.await
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import java.util.UUID
import java.util.concurrent.atomic.AtomicBoolean

internal data class NanoflowWidgetFocusReplayBatchResult(
  val retryRequired: Boolean,
  val remaining: Boolean,
)

internal fun focusReplayBatchCanContinue(processed: Int, startedAtMs: Long, nowMs: Long): Boolean =
  processed < NanoflowWidgetDurableReplayCoordinator.FOCUS_REPLAY_BATCH_MAX_EVENTS &&
    nowMs - startedAtMs < NanoflowWidgetDurableReplayCoordinator.FOCUS_REPLAY_BATCH_BUDGET_MS

internal object NanoflowWidgetDurableReplayCoordinator {
  private const val FOCUS_REPLAY_CONFIRMATION_TIMEOUT_MS = 60_000L
  internal const val FOCUS_REPLAY_BATCH_MAX_EVENTS = 8
  internal const val FOCUS_REPLAY_BATCH_BUDGET_MS = 25_000L
  private const val FOREGROUND_REPLAY_MAX_EVENTS = 2
  private const val FOREGROUND_REPLAY_BUDGET_MS = 4_000L
  private const val GATE_REPLAY_ENQUEUE_TIMEOUT_MS = 2_000L
  private val replayMutex = Mutex()
  private val focusReplayMutex = Mutex()
  internal var storeFactoryForTest: ((Context) -> NanoflowWidgetStore)? = null
  internal var gateEnqueueForTest: (suspend (Context, String, Boolean) -> Unit)? = null
  internal var gateOptimisticPresentationHookForTest: (() -> Unit)? = null
  private val replayScope = CoroutineScope(SupervisorJob() + Dispatchers.Default)

  suspend fun submitGateAction(context: Context, appWidgetId: Int, intent: Intent) {
    val appContext = context.applicationContext
    val store = storeFactoryForTest?.invoke(appContext) ?: NanoflowWidgetStore(appContext)
    val binding = store.readBinding()
    val gateAction = intent.getStringExtra(NanoflowWidgetActionFactory.EXTRA_GATE_ACTION)
    val entryId = resolveEntryId(appContext, store, appWidgetId, intent)
    val now = System.currentTimeMillis()
    val event = NanoflowWidgetReplayEvent(
      eventId = UUID.randomUUID().toString(),
      operationId = UUID.randomUUID().toString(),
      kind = "gate-action",
      appWidgetId = appWidgetId,
      gateAction = gateAction,
      entryId = entryId,
      appWidgetInstanceId = store.readInstanceId(appWidgetId),
      ownerDeviceId = binding?.deviceId ?: "unbound",
      bindingGeneration = binding?.bindingGeneration ?: 0,
      createdAtMs = now,
      updatedAtMs = now,
    )
    store.persistDurableReplayEvent(event)
    // Receiver path is local-only: apply the cached optimistic patch before returning.
    // The broadcast goAsync limit is ~10s even with goAsync; no network call may run here.
    runCatching {
      presentGateOptimisticOnly(appContext, appWidgetId, event)
    }.onFailure(::reportFailure)
    if (event.appWidgetInstanceId != null && entryId != null && binding != null &&
      widgetGateAction(gateAction) != null
    ) {
      scheduleGateReplay(appContext, event.eventId, requiresNetwork = true)
    }
  }

  fun submitFocusAction(
    context: Context,
    appWidgetId: Int,
    focusAction: String?,
    taskId: String?,
    waitMinutes: Int,
    finish: () -> Unit,
  ) {
    submitFocusEvent(
      context = context,
      appWidgetId = appWidgetId,
      focusAction = focusAction,
      taskId = taskId,
      waitMinutes = waitMinutes.coerceAtLeast(1),
      targetIndex = null,
      finish = finish,
    )
  }

  fun submitFocusSelect(context: Context, appWidgetId: Int, targetIndex: Int, taskId: String, finish: () -> Unit) {
    submitFocusEvent(
      context = context,
      appWidgetId = appWidgetId,
      focusAction = "promote-secondary",
      taskId = taskId,
      waitMinutes = 1,
      targetIndex = targetIndex,
      finish = finish,
    )
  }

  /**
   * Persist before attempting the replay lock. A background batch may own that lock for up to its
   * bounded budget; the foreground must release its action to the durable queue instead of waiting
   * for the full tail. If the lock is free, a short bounded head replay still gives immediate UX.
   */
  private fun submitFocusEvent(
    context: Context,
    appWidgetId: Int,
    focusAction: String?,
    taskId: String?,
    waitMinutes: Int,
    targetIndex: Int?,
    finish: () -> Unit,
  ) {
    replayScope.launch {
      val appContext = context.applicationContext
      val finished = AtomicBoolean(false)
      val finishOnce = {
        if (finished.compareAndSet(false, true)) runCatching(finish)
      }
      if (focusAction == NanoflowWidgetActionFactory.FOCUS_ACTION_WAIT) {
        submitLocalWaitMenu(appContext, appWidgetId, taskId, waitMinutes, targetIndex, finishOnce)
        return@launch
      }
      try {
        val store = NanoflowWidgetStore(appContext)
        val binding = store.readBinding()
        val now = System.currentTimeMillis()
        val event = NanoflowWidgetReplayEvent(
          eventId = UUID.randomUUID().toString(),
          operationId = UUID.randomUUID().toString(),
          kind = "focus-action",
          appWidgetId = appWidgetId,
          focusAction = focusAction,
          taskId = taskId,
          waitMinutes = waitMinutes,
          targetIndex = targetIndex,
          appWidgetInstanceId = store.readInstanceId(appWidgetId),
          ownerDeviceId = binding?.deviceId ?: "unbound",
          bindingGeneration = binding?.bindingGeneration ?: 0,
          createdAtMs = now,
          updatedAtMs = now,
        )
        store.persistDurableReplayEvent(event)
        scheduleFocusReplayIfNeeded(appContext, event)
        if (!replayMutex.tryLock()) {
          try {
            NanoflowWidgetFocusReplayWorker.scheduleContinuation(
              appContext,
              event.ownerDeviceId,
              event.bindingGeneration,
            ).await()
          } catch (error: Throwable) {
            reportFailure(error)
          }
          finishOnce()
          return@launch
        }
        try {
          replayPendingLocked(appContext, store, event.ownerDeviceId, event.bindingGeneration, event.eventId, finishOnce)
        } finally {
          replayMutex.unlock()
        }
      } catch (error: CancellationException) {
        finishOnce()
        throw error
      } catch (error: Throwable) {
        reportFailure(error)
        showCapacityFailureIfNeeded(context, error)
        finishOnce()
      }
    }
  }

  suspend fun submitGateNavigation(context: Context, appWidgetId: Int, delta: Int, finish: () -> Unit) {
    val finished = AtomicBoolean(false)
    val finishOnce = {
      if (finished.compareAndSet(false, true)) {
        runCatching(finish)
      }
    }
    try {
      val appContext = context.applicationContext
      val store = storeFactoryForTest?.invoke(appContext) ?: NanoflowWidgetStore(appContext)
      val binding = store.readBinding()
      val now = System.currentTimeMillis()
      val event = NanoflowWidgetReplayEvent(
        eventId = UUID.randomUUID().toString(),
        operationId = UUID.randomUUID().toString(),
        kind = "gate-navigation",
        appWidgetId = appWidgetId,
        delta = delta,
        appWidgetInstanceId = store.readInstanceId(appWidgetId),
        ownerDeviceId = binding?.deviceId ?: "unbound",
        bindingGeneration = binding?.bindingGeneration ?: 0,
        createdAtMs = now,
        updatedAtMs = now,
      )
      store.persistDurableReplayEvent(event)
      scheduleGateReplay(appContext, event.eventId, requiresNetwork = false)
      if (!replayMutex.tryLock()) {
        finishOnce()
        return
      }
      try {
        NanoflowWidgetGateNavigationProcessCoordinator.replayEvent(appContext, event, store, finishOnce)
      } finally {
        replayMutex.unlock()
      }
    } catch (error: CancellationException) {
      finishOnce()
      throw error
    } catch (error: Throwable) {
      reportFailure(error)
      finishOnce()
    }
  }

  private suspend fun replayPendingLocked(
    context: Context,
    store: NanoflowWidgetStore,
    ownerDeviceId: String,
    bindingGeneration: Int,
    finishEventId: String? = null,
    finish: () -> Unit = {},
  ) {
    var sawFinishEvent = false
    var processed = 0
    val deadline = SystemClock.elapsedRealtime() + FOREGROUND_REPLAY_BUDGET_MS
    try {
      val events = store.takeoverDurableReplayEvents(ownerDeviceId, bindingGeneration)
      for (event in events) {
        if (processed >= FOREGROUND_REPLAY_MAX_EVENTS || SystemClock.elapsedRealtime() >= deadline) break
        processed += 1
        if (event.eventId == finishEventId) sawFinishEvent = true
        when (event.kind) {
          "gate-navigation" -> NanoflowWidgetGateNavigationProcessCoordinator.replayEvent(
            context,
            event,
            store,
            if (event.eventId == finishEventId) finish else ({ }),
          )
          "gate-action" -> replayGateAction(context, store, event)
          "focus-action" -> focusReplayMutex.withLock {
            val remainingBudgetMs = (deadline - SystemClock.elapsedRealtime()).coerceAtLeast(1L)
            replayFocusAction(
              context,
              store,
              event,
              if (event.eventId == finishEventId) finish else ({ }),
              remainingBudgetMs,
            )
          }
        }
      }
    } finally {
      withContext(NonCancellable) {
        if (finishEventId != null && !sawFinishEvent) finish()
        scheduleContinuationIfNeeded(context, store, ownerDeviceId, bindingGeneration)
      }
    }
  }

  internal suspend fun replayGateAction(context: Context, store: NanoflowWidgetStore, event: NanoflowWidgetReplayEvent) {
    val claimed = store.claimDurableReplayEvent(event) ?: return
    val entryId = claimed.entryId?.takeIf { it.isNotBlank() }
    val intent = Intent(context, NanoflowWidgetReceiver::class.java).apply {
      action = NanoflowWidgetReceiver.ACTION_CLICK_ITEM
      putExtra(NanoflowWidgetReceiver.EXTRA_APP_WIDGET_ID, claimed.appWidgetId)
      putExtra(NanoflowWidgetReceiver.EXTRA_ITEM_TYPE, NanoflowWidgetActionFactory.ITEM_TYPE_GATE_ACTION)
      putExtra(NanoflowWidgetActionFactory.EXTRA_GATE_ACTION, claimed.gateAction)
      putExtra(NanoflowWidgetReceiver.EXTRA_GATE_ENTRY_ID, entryId)
    }
    if (widgetGateAction(claimed.gateAction) == null || entryId == null) {
      runCatching { NanoflowWidgetGateActionHandler.handle(context, claimed.appWidgetId, intent, claimed) }
        .onFailure(::reportFailure)
      store.updateDurableReplayEvent(claimed.eventId, "rejected", "gate-action identity is incomplete")
      return
    }
    if (claimed.ownerDeviceId == "unbound" || claimed.bindingGeneration < 1) {
      store.updateDurableReplayEvent(claimed.eventId, "rejected", "widget binding was unavailable when the action was captured")
      return
    }
    if (!isGateReplayIncarnationCurrent(claimed.appWidgetInstanceId, store.readInstanceId(claimed.appWidgetId))) {
      store.updateDurableReplayEvent(claimed.eventId, "rejected", "gate widget incarnation changed before replay")
      return
    }
    val delivery = settleGateDelivery(store, claimed) {
      NanoflowWidgetGateActionHandler.handle(context, claimed.appWidgetId, intent, claimed)
    }
    settleTerminalGateVisualRecovery(
      context,
      store,
      NanoflowWidgetRepository(context.applicationContext),
      claimed,
      delivery,
    )
  }

  internal suspend fun recoverGateEvent(context: Context, eventId: String): Boolean {
    val appContext = context.applicationContext
    val store = storeFactoryForTest?.invoke(appContext) ?: NanoflowWidgetStore(appContext)
    val kind = try {
      store.readDurableReplayEvents().singleOrNull { it.eventId == eventId }?.kind
    } catch (error: CancellationException) {
      throw error
    } catch (error: Throwable) {
      NanoflowWidgetTelemetry.warn(
        "widget_gate_replay_journal_unreadable",
        mapOf("errorType" to error.javaClass.simpleName),
        error,
      )
      return true
    }
    return when (kind) {
      "gate-action" -> recoverGateAction(appContext, eventId)
      "gate-navigation" -> recoverGateNavigation(appContext, eventId)
      else -> false
    }
  }

  internal suspend fun recoverGateAction(context: Context, eventId: String): Boolean {
    val appContext = context.applicationContext
    val store = storeFactoryForTest?.invoke(appContext) ?: NanoflowWidgetStore(appContext)
    if (!replayMutex.tryLock()) return true
    val claimed = try {
      val binding = store.readBinding()
      if (binding == null) {
        null
      } else {
        val event = store.takeoverDurableReplayEvents(binding.deviceId, binding.bindingGeneration, eventId)
          .singleOrNull()
        if (event?.kind == "gate-action") store.claimDurableReplayEvent(event) else null
      }
    } finally {
      replayMutex.unlock()
    } ?: return false
    // The durable claim fences duplicates while this worker waits for the network.
    // A later widget tap can persist and render without waiting on that request.
    val action = widgetGateAction(claimed.gateAction)
    val entryId = claimed.entryId
    val repository = NanoflowWidgetRepository(appContext)
    val delivery = settleGateDelivery(store, claimed) {
      val installed = AppWidgetManager.getInstance(appContext).getAppWidgetIds(
        ComponentName(appContext, NanoflowWidgetReceiver::class.java),
      )
      if (action == null || entryId.isNullOrBlank() ||
        claimed.appWidgetId !in installed ||
        !isGateReplayIncarnationCurrent(claimed.appWidgetInstanceId, store.readInstanceId(claimed.appWidgetId))
      ) {
        WidgetGateDelivery.REJECTED
      } else {
        repository.markBlackBoxEntry(
          claimed.appWidgetId, entryId, action, claimed.ownerDeviceId, claimed.operationId, claimed.bindingGeneration,
        )
      }
    }
    settleTerminalGateVisualRecovery(appContext, store, repository, claimed, delivery)
    if (delivery != WidgetGateDelivery.RETRY) {
      if (delivery == WidgetGateDelivery.CONFIRMED && action == BlackBoxEntryAction.READ) {
        NanoflowWidgetRefreshWorker.scheduleGateReadCooldownRefresh(appContext, claimed.appWidgetId)
      }
      NanoflowWidgetRefreshWorker.enqueue(appContext, reason = "gate-action-recovered")
    }
    return delivery == WidgetGateDelivery.RETRY
  }

  internal suspend fun recoverGateNavigation(context: Context, eventId: String): Boolean {
    val appContext = context.applicationContext
    val store = storeFactoryForTest?.invoke(appContext) ?: NanoflowWidgetStore(appContext)
    if (!replayMutex.tryLock()) return true
    try {
      // Use the event's own owner/generation so an unbound local navigation can still settle;
      // takeover itself rejects a stale owner whose binding has changed.
      val candidate = store.readDurableReplayEvents().singleOrNull { it.eventId == eventId } ?: return false
      val event = store.takeoverDurableReplayEvents(candidate.ownerDeviceId, candidate.bindingGeneration, eventId)
        .singleOrNull() ?: return false
      if (event.kind != "gate-navigation") return false
      if (event.appWidgetInstanceId.isNullOrBlank()) {
        val claimed = store.claimDurableReplayEvent(event) ?: return false
        store.updateDurableReplayEvent(
          claimed.eventId,
          "rejected",
          "legacy gate-navigation missing instance id; retired without replay",
        )
        NanoflowWidgetTelemetry.warn(
          "widget_gate_navigation_legacy_retired",
          mapOf("appWidgetId" to event.appWidgetId),
        )
        return false
      }
      NanoflowWidgetGateNavigationProcessCoordinator.replayEvent(appContext, event, store)
      val status = store.readDurableReplayEvents().singleOrNull { it.eventId == eventId }?.status
      return status == "pending" || status == "processing" || status == "failed"
    } finally {
      replayMutex.unlock()
    }
  }

  internal suspend fun recoverFocusAction(context: Context, eventId: String): Boolean =
    replayMutex.withLock replayLock@ {
      focusReplayMutex.withLock {
        val appContext = context.applicationContext
        val store = storeFactoryForTest?.invoke(appContext) ?: NanoflowWidgetStore(appContext)
        val binding = store.readBinding() ?: return@replayLock false
        val event = store.takeoverDurableReplayEvents(binding.deviceId, binding.bindingGeneration, eventId)
          .singleOrNull() ?: return@replayLock false
        val claimed = if (event.kind == "focus-action") store.claimDurableReplayEvent(event) else null
        claimed?.let { replayFocusActionAndSettle(appContext, store, it) } ?: false
      }
    }

  /**
   * Drains one owner/generation in journal order. A single WorkManager chain calls this method so
   * independent per-event workers cannot reorder focus mutations.
   */
  internal suspend fun recoverFocusBatch(
    context: Context,
    ownerDeviceId: String,
    bindingGeneration: Int,
  ): NanoflowWidgetFocusReplayBatchResult {
    // Never let a busy foreground gate/navigation path hold the worker past its budget.
    // A busy lock is a retry signal; the 25s budget starts only when the batch owns both locks.
    if (!replayMutex.tryLock()) {
      return NanoflowWidgetFocusReplayBatchResult(retryRequired = true, remaining = true)
    }
    try {
      if (!focusReplayMutex.tryLock()) {
        return NanoflowWidgetFocusReplayBatchResult(retryRequired = true, remaining = true)
      }
      try {
        return recoverFocusBatchLocked(context, ownerDeviceId, bindingGeneration)
      } finally {
        focusReplayMutex.unlock()
      }
    } finally {
      replayMutex.unlock()
    }
  }

  private suspend fun recoverFocusBatchLocked(
    context: Context,
    ownerDeviceId: String,
    bindingGeneration: Int,
  ): NanoflowWidgetFocusReplayBatchResult {
    val appContext = context.applicationContext
    val store = storeFactoryForTest?.invoke(appContext) ?: NanoflowWidgetStore(appContext)
    val binding = store.readBinding() ?: return NanoflowWidgetFocusReplayBatchResult(false, false)
    if (binding.deviceId != ownerDeviceId || binding.bindingGeneration != bindingGeneration) {
      return NanoflowWidgetFocusReplayBatchResult(false, false)
    }
    store.retireInactiveReplayEvents(ownerDeviceId, bindingGeneration)
    val eventIds = store.readDurableReplayEvents()
      .filter { event ->
        event.kind == "focus-action" &&
          event.ownerDeviceId == ownerDeviceId &&
          event.bindingGeneration == bindingGeneration &&
          (event.status == "pending" || event.status == "processing" || event.status == "failed")
      }
      .map { it.eventId }
    val startedAtMs = SystemClock.elapsedRealtime()
    val deadline = startedAtMs + FOCUS_REPLAY_BATCH_BUDGET_MS
    var processed = 0
    for (eventId in eventIds) {
      if (!focusReplayBatchCanContinue(processed, startedAtMs, SystemClock.elapsedRealtime())) break
      processed += 1
      val event = store.takeoverDurableReplayEvents(ownerDeviceId, bindingGeneration, eventId)
        .singleOrNull() ?: continue
      val claimed = store.claimDurableReplayEvent(event) ?: continue
      // WAIT opens a local menu and must only be consumed by the user's foreground tap.
      // Background workers reject stale local-only/identity-incomplete actions as evidence.
      if (!isNetworkReplayableFocusAction(claimed.focusAction, claimed.taskId, claimed.targetIndex)) {
        store.updateDurableReplayEvent(
          claimed.eventId,
          "rejected",
          "focus action is local-only or incomplete; background replay skipped",
        )
        continue
      }
      val remainingBudgetMs = (deadline - SystemClock.elapsedRealtime()).coerceAtLeast(1L)
      if (replayFocusActionAndSettle(appContext, store, claimed, remainingBudgetMs)) {
        return NanoflowWidgetFocusReplayBatchResult(true, true)
      }
    }
    return NanoflowWidgetFocusReplayBatchResult(
      retryRequired = false,
      remaining = hasActiveFocusEvents(store, ownerDeviceId, bindingGeneration),
    )
  }

  private suspend fun hasActiveFocusEvents(
    store: NanoflowWidgetStore,
    ownerDeviceId: String,
    bindingGeneration: Int,
  ): Boolean = store.readDurableReplayEvents().any { event ->
    event.kind == "focus-action" &&
      event.ownerDeviceId == ownerDeviceId &&
      event.bindingGeneration == bindingGeneration &&
      (event.status == "pending" || event.status == "processing" || event.status == "failed")
  }

  private suspend fun replayFocusActionAndSettle(
    context: Context,
    store: NanoflowWidgetStore,
    claimed: NanoflowWidgetReplayEvent,
    confirmationTimeoutMs: Long = FOCUS_REPLAY_CONFIRMATION_TIMEOUT_MS,
  ): Boolean {
    try {
      val binding = store.readBinding()
      if (claimed.ownerDeviceId == "unbound" || claimed.bindingGeneration < 1 ||
        binding?.deviceId != claimed.ownerDeviceId || binding.bindingGeneration != claimed.bindingGeneration
      ) {
        store.updateDurableReplayEvent(claimed.eventId, "rejected", "focus binding changed before replay")
        return false
      }
      if (!isValidFocusReplayAction(claimed.focusAction, claimed.taskId, claimed.targetIndex)) {
        store.updateDurableReplayEvent(claimed.eventId, "rejected", "focus action identity is incomplete")
        return false
      }
      val currentInstanceId = store.readInstanceId(claimed.appWidgetId)
      if (!isFocusReplayIncarnationCurrent(claimed.appWidgetInstanceId, currentInstanceId)) {
        store.updateDurableReplayEvent(claimed.eventId, "rejected", "focus widget incarnation changed before replay")
        return false
      }
      focusReplayHookForTest?.invoke(claimed)
      val disposition = submitFocusActionAndAwait(
        context = context,
        appWidgetId = claimed.appWidgetId,
        focusAction = claimed.focusAction,
        taskId = claimed.taskId,
        waitMinutes = claimed.waitMinutes ?: 1,
        targetIndex = claimed.targetIndex ?: 0,
        event = claimed,
        confirmationTimeoutMs = confirmationTimeoutMs,
      )
      when (disposition) {
        NanoflowWidgetFocusReplayDisposition.CONFIRMED -> {
          store.updateDurableReplayEvent(claimed.eventId, "finished")
          return false
        }
        NanoflowWidgetFocusReplayDisposition.REJECTED -> {
          store.updateDurableReplayEvent(
            claimed.eventId,
            "rejected",
            "focus action was rejected without a remote receipt",
          )
          return false
        }
        NanoflowWidgetFocusReplayDisposition.RETRY -> {
          val retry = claimed.attemptCount < MAX_WIDGET_FOCUS_REPLAY_ATTEMPTS
          store.updateDurableReplayEvent(
            claimed.eventId,
            if (retry) "failed" else "needs-review",
            if (retry) "focus action awaits delivery" else "focus replay retry budget exhausted without a receipt",
          )
          return retry
        }
      }
    } catch (error: Throwable) {
      markFocusReplayFailed(store, claimed.eventId)
      throw error
    }
  }

  internal var focusReplayHookForTest: (suspend (NanoflowWidgetReplayEvent) -> Unit)? = null

  private suspend fun markFocusReplayFailed(store: NanoflowWidgetStore, eventId: String) {
    withContext(NonCancellable) {
      try {
        store.updateDurableReplayEvent(eventId, "failed", "focus replay interrupted")
      } catch (_: Throwable) {
        // Preserve the original failure; a later process can still recover the claim.
      }
    }
  }

  private suspend fun submitFocusActionAndAwait(
    context: Context,
    appWidgetId: Int,
    focusAction: String?,
    taskId: String?,
    waitMinutes: Int,
    targetIndex: Int?,
    event: NanoflowWidgetReplayEvent,
    confirmationTimeoutMs: Long = FOCUS_REPLAY_CONFIRMATION_TIMEOUT_MS,
  ): NanoflowWidgetFocusReplayDisposition = withTimeoutOrNull(confirmationTimeoutMs) {
    val result = CompletableDeferred<NanoflowWidgetFocusReplayDisposition>()
    NanoflowWidgetFocusMutationProcessCoordinator.submitFocusActionInternal(
      context = context,
      appWidgetId = appWidgetId,
      focusAction = focusAction,
      taskId = taskId,
      waitMinutes = waitMinutes,
      targetIndex = targetIndex,
      event = event,
      finish = { result.complete(NanoflowWidgetFocusReplayDisposition.RETRY) },
    ) { disposition -> result.complete(disposition) }
    result.await()
  } ?: NanoflowWidgetFocusReplayDisposition.RETRY

  private suspend fun renderRecoveredGateWidget(
    context: Context,
    repository: NanoflowWidgetRepository,
    appWidgetId: Int,
    ticket: NanoflowWidgetAuthoritativeRefreshTicket,
  ) {
    val appWidgetManager = AppWidgetManager.getInstance(context)
    NanoflowWidgetReceiver.renderAndApplyWidget(
      context,
      appWidgetManager,
      repository,
      appWidgetId,
      partialUpdate = true,
      authoritativeTicket = ticket,
      afterApply = { NanoflowWidgetReceiver.notifyActionListsDataChanged(appWidgetManager, appWidgetId) },
    )
  }

  private suspend fun settleTerminalGateVisualRecovery(
    context: Context,
    store: NanoflowWidgetStore,
    repository: NanoflowWidgetRepository,
    event: NanoflowWidgetReplayEvent,
    delivery: WidgetGateDelivery,
  ) {
    when (delivery) {
      WidgetGateDelivery.CONFIRMED -> store.clearGateRollbackPreimage(event.appWidgetId, event.eventId)
      WidgetGateDelivery.REJECTED, WidgetGateDelivery.UNCONFIRMED -> {
        val terminalStatus = if (delivery == WidgetGateDelivery.REJECTED) "rejected" else "needs-review"
        val recovery = store.recoverGateOptimisticVisual(event.appWidgetId, event, terminalStatus)
        if (recovery.ticket != null) {
          runCatching {
            renderRecoveredGateWidget(context.applicationContext, repository, event.appWidgetId, recovery.ticket)
          }.onFailure(::reportFailure)
        } else {
          runCatching {
            var committed: NanoflowWidgetAuthoritativeRefreshTicket? = null
            repository.refreshSummary(event.appWidgetId, onCommitted = { committed = it })
            committed?.let { ticket ->
              renderRecoveredGateWidget(context.applicationContext, repository, event.appWidgetId, ticket)
            }
          }.onFailure(::reportFailure)
        }
      }
      WidgetGateDelivery.RETRY -> Unit
    }
  }

  private suspend fun settleGateDelivery(
    store: NanoflowWidgetStore,
    event: NanoflowWidgetReplayEvent,
    submit: suspend () -> WidgetGateDelivery,
  ): WidgetGateDelivery {
    val delivery = try {
      if (event.attemptCount > MAX_WIDGET_GATE_ATTEMPTS) WidgetGateDelivery.RETRY else submit()
    } catch (error: CancellationException) {
      withContext(NonCancellable) {
        store.updateDurableReplayEvent(event.eventId, "failed", "gate replay interrupted")
      }
      throw error
    } catch (error: Exception) {
      reportFailure(error)
      WidgetGateDelivery.RETRY
    }
    val state = delivery.settlement(event.attemptCount)
    withContext(NonCancellable) { store.updateDurableReplayEvent(event.eventId, state.status, state.error) }
    return state.delivery
  }

  private suspend fun replayFocusAction(
    context: Context,
    store: NanoflowWidgetStore,
    event: NanoflowWidgetReplayEvent,
    finish: () -> Unit,
    confirmationTimeoutMs: Long = FOCUS_REPLAY_CONFIRMATION_TIMEOUT_MS,
  ) {
    val claimed = store.claimDurableReplayEvent(event) ?: run {
      runCatching(finish)
      return
    }
    try {
      val binding = store.readBinding()
      if (claimed.ownerDeviceId == "unbound" || claimed.bindingGeneration < 1 ||
        binding?.deviceId != claimed.ownerDeviceId || binding.bindingGeneration != claimed.bindingGeneration
      ) {
        store.updateDurableReplayEvent(claimed.eventId, "rejected", "focus binding changed before replay")
        runCatching(finish)
        return
      }
      if (!isValidFocusReplayAction(claimed.focusAction, claimed.taskId, claimed.targetIndex)) {
        store.updateDurableReplayEvent(claimed.eventId, "rejected", "focus action identity is incomplete")
        runCatching(finish)
        return
      }
      val currentInstanceId = store.readInstanceId(claimed.appWidgetId)
      if (!isFocusReplayIncarnationCurrent(claimed.appWidgetInstanceId, currentInstanceId)) {
        store.updateDurableReplayEvent(claimed.eventId, "rejected", "focus widget incarnation changed before replay")
        runCatching(finish)
        return
      }
      val completion = CompletableDeferred<NanoflowWidgetFocusReplayDisposition>()
      NanoflowWidgetFocusMutationProcessCoordinator.submitFocusActionInternal(
        context = context,
        appWidgetId = claimed.appWidgetId,
        focusAction = claimed.focusAction,
        taskId = claimed.taskId,
        waitMinutes = claimed.waitMinutes ?: 1,
        targetIndex = claimed.targetIndex ?: 0,
        event = claimed,
        finish = { completion.complete(NanoflowWidgetFocusReplayDisposition.RETRY) },
      ) { disposition -> completion.complete(disposition) }
      val disposition = withTimeoutOrNull(confirmationTimeoutMs) { completion.await() }
        ?: NanoflowWidgetFocusReplayDisposition.RETRY
      when (disposition) {
        NanoflowWidgetFocusReplayDisposition.CONFIRMED -> store.updateDurableReplayEvent(claimed.eventId, "finished")
        NanoflowWidgetFocusReplayDisposition.REJECTED -> store.updateDurableReplayEvent(
          claimed.eventId,
          "rejected",
          "focus action was rejected without a remote receipt",
        )
        NanoflowWidgetFocusReplayDisposition.RETRY -> store.updateDurableReplayEvent(
          claimed.eventId,
          "failed",
          "focus action was not confirmed",
        )
      }
      runCatching(finish)
    } catch (error: Throwable) {
      markFocusReplayFailed(store, claimed.eventId)
      runCatching(finish)
      if (error is CancellationException) throw error
      reportFailure(error)
    }
  }

  /**
   * WAIT only opens the local wait menu. It is never persisted or replayed by a background
   * worker, so a stale process cannot expand the menu for the user after a restart.
   */
  private suspend fun submitLocalWaitMenu(
    context: Context,
    appWidgetId: Int,
    taskId: String?,
    waitMinutes: Int,
    targetIndex: Int?,
    finish: () -> Unit,
  ) {
    val binding = runCatching {
      (storeFactoryForTest?.invoke(context) ?: NanoflowWidgetStore(context)).readBinding()
    }.getOrNull()
    val now = System.currentTimeMillis()
    val event = NanoflowWidgetReplayEvent(
      eventId = UUID.randomUUID().toString(),
      operationId = UUID.randomUUID().toString(),
      kind = "focus-action",
      appWidgetId = appWidgetId,
      focusAction = NanoflowWidgetActionFactory.FOCUS_ACTION_WAIT,
      taskId = taskId,
      waitMinutes = waitMinutes,
      targetIndex = targetIndex,
      appWidgetInstanceId = null,
      ownerDeviceId = binding?.deviceId ?: "unbound",
      bindingGeneration = binding?.bindingGeneration ?: 0,
      createdAtMs = now,
      updatedAtMs = now,
    )
    NanoflowWidgetFocusMutationProcessCoordinator.submitFocusActionInternal(
      context = context,
      appWidgetId = appWidgetId,
      focusAction = NanoflowWidgetActionFactory.FOCUS_ACTION_WAIT,
      taskId = taskId,
      waitMinutes = waitMinutes,
      targetIndex = targetIndex,
      event = event,
      finish = finish,
    ) { finish() }
  }

  private suspend fun resolveEntryId(
    context: Context,
    store: NanoflowWidgetStore,
    appWidgetId: Int,
    intent: Intent,
  ): String? = intent.getStringExtra(NanoflowWidgetReceiver.EXTRA_GATE_ENTRY_ID)?.takeIf { it.isNotBlank() }
    ?: runCatching {
      val summary = store.readSummary(appWidgetId) ?: return@runCatching null
      NanoflowWidgetRepository(context).resolveDisplayedGateEntries(appWidgetId, summary).firstOrNull()?.entryId
    }.getOrNull()?.takeIf { it.isNotBlank() }
    ?: store.readGateSelectedEntryId(appWidgetId)?.takeIf { it.isNotBlank() }

  private suspend fun scheduleContinuationIfNeeded(
    context: Context,
    store: NanoflowWidgetStore,
    ownerDeviceId: String,
    bindingGeneration: Int,
  ) {
    val binding = store.readBinding() ?: return
    if (binding.deviceId != ownerDeviceId || binding.bindingGeneration != bindingGeneration) return
    if (!hasActiveFocusEvents(store, ownerDeviceId, bindingGeneration)) return
    runCatching {
      NanoflowWidgetFocusReplayWorker.scheduleContinuation(context, ownerDeviceId, bindingGeneration).await()
    }.onFailure(::reportFailure)
  }

  private suspend fun scheduleFocusReplayIfNeeded(context: Context, event: NanoflowWidgetReplayEvent) {
    if (event.ownerDeviceId == "unbound" || event.bindingGeneration < 1 ||
      event.appWidgetInstanceId.isNullOrBlank() ||
      !isNetworkReplayableFocusAction(event.focusAction, event.taskId, event.targetIndex)
    ) return
    runCatching {
      NanoflowWidgetFocusReplayWorker.schedule(context, event.ownerDeviceId, event.bindingGeneration).await()
    }.onFailure(::reportFailure)
  }

  /**
   * Receiver-side local presentation only. It applies the cached optimistic patch and renders;
   * it never performs network I/O and never takes the replay mutex.
   */
  private suspend fun presentGateOptimisticOnly(context: Context, appWidgetId: Int, event: NanoflowWidgetReplayEvent) {
    gateOptimisticPresentationHookForTest?.invoke()
    val entryAction = widgetGateAction(event.gateAction) ?: return
    val entryId = event.entryId?.takeIf { it.isNotBlank() } ?: return
    val repository = NanoflowWidgetRepository(context)
    val result = runCatching {
      repository.applyOptimisticBlackBoxAction(appWidgetId, entryId, entryAction, event)
    }.onFailure(::reportFailure).getOrDefault(WidgetOptimisticResult.CurrentNoSnapshot)
    when (result) {
      is WidgetOptimisticResult.Committed ->
        NanoflowWidgetGateActionHandler.renderOptimistic(context, repository, appWidgetId, result.snapshot)
      WidgetOptimisticResult.CurrentNoSnapshot -> Unit
      WidgetOptimisticResult.RejectedStale -> Unit
    }
  }

  internal suspend fun <T> withReplayMutexForTest(block: suspend () -> T): T = replayMutex.withLock { block() }

  private suspend fun scheduleGateReplay(context: Context, eventId: String, requiresNetwork: Boolean) {
    // Keep the enqueue attempt alive across receiver cancellation, but bound the wait. If the
    // WorkManager write is late or lost, the durable event is recovered by reschedulePending.
    val enqueued = withContext(NonCancellable) {
      runCatching {
        withTimeoutOrNull(GATE_REPLAY_ENQUEUE_TIMEOUT_MS) {
          gateEnqueueForTest?.invoke(context, eventId, requiresNetwork)
            ?: NanoflowWidgetGateReplayWorker.schedule(context, eventId, requiresNetwork = requiresNetwork).await()
          true
        } ?: false
      }.getOrElse { error ->
        reportFailure(error)
        false
      }
    }
    if (!enqueued) {
      reportFailure(IllegalStateException("widget gate replay enqueue not confirmed; periodic reschedule will recover"))
    }
  }

  private fun showCapacityFailureIfNeeded(context: Context, error: Throwable) {
    if (error !is NanoflowWidgetReplayCapacityExceededException) return
    runCatching {
      Toast.makeText(
        context.applicationContext,
        R.string.nanoflow_widget_focus_replay_capacity_toast,
        Toast.LENGTH_SHORT,
      ).show()
    }
    replayScope.launch {
      runCatching { NanoflowWidgetReplayEvidenceExporter.exportIfNeeded(context.applicationContext) }
    }
  }

  private fun reportFailure(error: Throwable) {
    NanoflowWidgetTelemetry.warn(
      event = "widget_durable_replay_failed",
      fields = mapOf("errorType" to error.javaClass.simpleName),
      error = error,
    )
  }
}

internal fun isNetworkReplayableFocusAction(
  focusAction: String?,
  taskId: String?,
  targetIndex: Int?,
): Boolean = when (focusAction) {
  NanoflowWidgetActionFactory.FOCUS_ACTION_COMPLETE,
  NanoflowWidgetActionFactory.FOCUS_ACTION_WAIT_PRESET -> !taskId.isNullOrBlank()
  "promote-secondary" -> !taskId.isNullOrBlank() && targetIndex != null && targetIndex >= 0
  else -> false
}

internal fun isValidFocusReplayAction(
  focusAction: String?,
  taskId: String?,
  targetIndex: Int?,
): Boolean = when (focusAction) {
  NanoflowWidgetActionFactory.FOCUS_ACTION_COMPLETE,
  NanoflowWidgetActionFactory.FOCUS_ACTION_WAIT_PRESET -> !taskId.isNullOrBlank()
  NanoflowWidgetActionFactory.FOCUS_ACTION_WAIT -> true
  "promote-secondary" -> !taskId.isNullOrBlank() && targetIndex != null && targetIndex >= 0
  else -> false
}

internal fun isFocusReplayIncarnationCurrent(claimedInstanceId: String?, currentInstanceId: String?): Boolean =
  !claimedInstanceId.isNullOrBlank() && claimedInstanceId == currentInstanceId

internal fun isGateReplayIncarnationCurrent(claimedInstanceId: String?, currentInstanceId: String?): Boolean =
  !claimedInstanceId.isNullOrBlank() && claimedInstanceId == currentInstanceId
