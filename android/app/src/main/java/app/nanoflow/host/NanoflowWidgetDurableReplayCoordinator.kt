package app.nanoflow.host

import android.appwidget.AppWidgetManager
import android.content.ComponentName
import android.content.Context
import android.content.Intent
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

internal object NanoflowWidgetDurableReplayCoordinator {
  private const val FOCUS_REPLAY_CONFIRMATION_TIMEOUT_MS = 60_000L
  private val replayMutex = Mutex()
  private val focusReplayMutex = Mutex()
  internal var storeFactoryForTest: ((Context) -> NanoflowWidgetStore)? = null
  private val replayScope = CoroutineScope(SupervisorJob() + Dispatchers.Default)

  suspend fun submitGateAction(context: Context, appWidgetId: Int, intent: Intent) = replayMutex.withLock {
    val appContext = context.applicationContext
    val store = NanoflowWidgetStore(appContext)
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
    if (event.appWidgetInstanceId != null && entryId != null && binding != null &&
      widgetGateAction(gateAction) != null
    ) {
      try {
        withContext(NonCancellable) { NanoflowWidgetGateReplayWorker.schedule(appContext, event.eventId).await() }
      } catch (error: CancellationException) {
        throw error
      } catch (error: Exception) {
        reportFailure(error)
      }
    }
    // Present this tap immediately. Older durable events are recovered independently.
    replayGateAction(appContext, store, event)
  }

  fun submitFocusAction(
    context: Context,
    appWidgetId: Int,
    focusAction: String?,
    taskId: String?,
    waitMinutes: Int,
    finish: () -> Unit,
  ) {
    replayScope.launch {
      try {
        replayMutex.withLock {
          val appContext = context.applicationContext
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
            waitMinutes = waitMinutes.coerceAtLeast(1),
            appWidgetInstanceId = store.readInstanceId(appWidgetId),
            ownerDeviceId = binding?.deviceId ?: "unbound",
            bindingGeneration = binding?.bindingGeneration ?: 0,
            createdAtMs = now,
            updatedAtMs = now,
          )
          store.persistDurableReplayEvent(event)
          scheduleFocusReplayIfNeeded(appContext, event)
          replayPendingLocked(appContext, store, event.ownerDeviceId, event.bindingGeneration, event.eventId, finish)
        }
      } catch (error: CancellationException) {
        runCatching(finish)
        throw error
      } catch (error: Throwable) {
        reportFailure(error)
        showCapacityFailureIfNeeded(context, error)
        runCatching(finish)
      }
    }
  }

  fun submitFocusSelect(context: Context, appWidgetId: Int, targetIndex: Int, taskId: String, finish: () -> Unit) {
    replayScope.launch {
      try {
        replayMutex.withLock {
          val appContext = context.applicationContext
          val store = NanoflowWidgetStore(appContext)
          val binding = store.readBinding()
          val now = System.currentTimeMillis()
          val event = NanoflowWidgetReplayEvent(
            eventId = UUID.randomUUID().toString(), operationId = UUID.randomUUID().toString(), kind = "focus-action",
            appWidgetId = appWidgetId, focusAction = "promote-secondary", taskId = taskId,
            targetIndex = targetIndex, appWidgetInstanceId = store.readInstanceId(appWidgetId),
            ownerDeviceId = binding?.deviceId ?: "unbound",
            bindingGeneration = binding?.bindingGeneration ?: 0, createdAtMs = now, updatedAtMs = now,
          )
          store.persistDurableReplayEvent(event)
          scheduleFocusReplayIfNeeded(appContext, event)
          replayPendingLocked(appContext, store, event.ownerDeviceId, event.bindingGeneration, event.eventId, finish)
        }
      } catch (error: Throwable) {
        reportFailure(error)
        showCapacityFailureIfNeeded(context, error)
        runCatching(finish)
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
      replayMutex.withLock {
        val appContext = context.applicationContext
        val store = NanoflowWidgetStore(appContext)
        val binding = store.readBinding()
        val now = System.currentTimeMillis()
        val event = NanoflowWidgetReplayEvent(
          eventId = UUID.randomUUID().toString(),
          operationId = UUID.randomUUID().toString(),
          kind = "gate-navigation",
          appWidgetId = appWidgetId,
          delta = delta,
          ownerDeviceId = binding?.deviceId ?: "unbound",
          bindingGeneration = binding?.bindingGeneration ?: 0,
          createdAtMs = now,
          updatedAtMs = now,
        )
        store.persistDurableReplayEvent(event)
        replayPendingLocked(appContext, store, event.ownerDeviceId, event.bindingGeneration, event.eventId, finishOnce)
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
    try {
      val events = store.takeoverDurableReplayEvents(ownerDeviceId, bindingGeneration)
      for (event in events) {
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
            replayFocusAction(context, store, event, if (event.eventId == finishEventId) finish else ({ }))
          }
        }
      }
    } finally {
      if (finishEventId != null && !sawFinishEvent) finish()
    }
  }

  private suspend fun replayGateAction(context: Context, store: NanoflowWidgetStore, event: NanoflowWidgetReplayEvent) {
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
    settleGateDelivery(store, claimed) {
      if (claimed.appWidgetInstanceId?.let { it != store.readInstanceId(claimed.appWidgetId) } == true) {
        WidgetGateDelivery.REJECTED
      } else {
        NanoflowWidgetGateActionHandler.handle(context, claimed.appWidgetId, intent, claimed)
      }
    }
  }

  internal suspend fun recoverGateAction(context: Context, eventId: String): Boolean {
    val appContext = context.applicationContext
    val store = NanoflowWidgetStore(appContext)
    val claimed = replayMutex.withLock {
      val binding = store.readBinding() ?: return@withLock null
      val event = store.takeoverDurableReplayEvents(binding.deviceId, binding.bindingGeneration, eventId)
        .singleOrNull() ?: return@withLock null
      if (event.kind == "gate-action") store.claimDurableReplayEvent(event) else null
    } ?: return false
    // The durable claim fences duplicates while this worker waits for the network.
    // A later widget tap can persist and render without waiting on that request.
    val action = widgetGateAction(claimed.gateAction)
    val entryId = claimed.entryId
    val delivery = settleGateDelivery(store, claimed) {
      val installed = AppWidgetManager.getInstance(appContext).getAppWidgetIds(
        ComponentName(appContext, NanoflowWidgetReceiver::class.java),
      )
      if (action == null || entryId.isNullOrBlank() || claimed.appWidgetInstanceId == null ||
        claimed.appWidgetId !in installed || claimed.appWidgetInstanceId != store.readInstanceId(claimed.appWidgetId)
      ) {
        WidgetGateDelivery.REJECTED
      } else {
        NanoflowWidgetRepository(appContext).markBlackBoxEntry(
          claimed.appWidgetId, entryId, action, claimed.ownerDeviceId, claimed.operationId, claimed.bindingGeneration,
        )
      }
    }
    if (delivery != WidgetGateDelivery.RETRY) {
      if (delivery == WidgetGateDelivery.CONFIRMED && action == BlackBoxEntryAction.READ) {
        NanoflowWidgetRefreshWorker.scheduleGateReadCooldownRefresh(appContext, claimed.appWidgetId)
      }
      NanoflowWidgetRefreshWorker.enqueue(appContext, reason = "gate-action-recovered")
    }
    return delivery == WidgetGateDelivery.RETRY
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
  ): Boolean = replayMutex.withLock replayLock@ {
    focusReplayMutex.withLock {
      val appContext = context.applicationContext
      val store = storeFactoryForTest?.invoke(appContext) ?: NanoflowWidgetStore(appContext)
      val binding = store.readBinding() ?: return@replayLock false
      if (binding.deviceId != ownerDeviceId || binding.bindingGeneration != bindingGeneration) {
        return@replayLock false
      }
      val eventIds = store.readDurableReplayEvents()
        .filter { event ->
          event.kind == "focus-action" &&
            event.ownerDeviceId == ownerDeviceId &&
            event.bindingGeneration == bindingGeneration &&
            (event.status == "pending" || event.status == "processing" || event.status == "failed")
        }
        .map { it.eventId }
      for (eventId in eventIds) {
        val event = store.takeoverDurableReplayEvents(ownerDeviceId, bindingGeneration, eventId)
          .singleOrNull() ?: continue
        val claimed = store.claimDurableReplayEvent(event) ?: continue
        if (replayFocusActionAndSettle(appContext, store, claimed)) return@replayLock true
      }
      false
    }
  }

  private suspend fun replayFocusActionAndSettle(
    context: Context,
    store: NanoflowWidgetStore,
    claimed: NanoflowWidgetReplayEvent,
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
      val confirmed = submitFocusActionAndAwait(
        context = context,
        appWidgetId = claimed.appWidgetId,
        focusAction = claimed.focusAction,
        taskId = claimed.taskId,
        waitMinutes = claimed.waitMinutes ?: 1,
        targetIndex = claimed.targetIndex ?: 0,
        event = claimed,
      )
      val retry = !confirmed && claimed.attemptCount < MAX_WIDGET_FOCUS_REPLAY_ATTEMPTS
      val status = when {
        confirmed -> "finished"
        retry -> "failed"
        else -> "needs-review"
      }
      val error = when {
        confirmed -> null
        retry -> "focus action awaits delivery"
        else -> "focus replay retry budget exhausted without a receipt"
      }
      store.updateDurableReplayEvent(claimed.eventId, status, error)
      return retry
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
  ): Boolean = withTimeoutOrNull(FOCUS_REPLAY_CONFIRMATION_TIMEOUT_MS) {
    val result = CompletableDeferred<Boolean>()
    NanoflowWidgetFocusMutationProcessCoordinator.submitFocusActionInternal(
      context = context,
      appWidgetId = appWidgetId,
      focusAction = focusAction,
      taskId = taskId,
      waitMinutes = waitMinutes,
      targetIndex = targetIndex,
      event = event,
      finish = { result.complete(false) },
    ) { confirmed -> result.complete(confirmed) }
    result.await()
  } ?: false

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
      val completion = CompletableDeferred<Boolean>()
      NanoflowWidgetFocusMutationProcessCoordinator.submitFocusActionInternal(
        context = context,
        appWidgetId = claimed.appWidgetId,
        focusAction = claimed.focusAction,
        taskId = claimed.taskId,
        waitMinutes = claimed.waitMinutes ?: 1,
        targetIndex = claimed.targetIndex ?: 0,
        event = claimed,
        finish = { completion.complete(false) },
      ) { confirmed -> completion.complete(confirmed) }
      val confirmed = withTimeoutOrNull(FOCUS_REPLAY_CONFIRMATION_TIMEOUT_MS) { completion.await() } ?: false
      store.updateDurableReplayEvent(
        claimed.eventId,
        if (confirmed) "finished" else "failed",
        if (confirmed) null else "focus action was not confirmed",
      )
      if (!confirmed && isNetworkReplayableFocusAction(claimed.focusAction, claimed.taskId, claimed.targetIndex)) {
        runCatching {
          NanoflowWidgetFocusReplayWorker.schedule(context, claimed.ownerDeviceId, claimed.bindingGeneration)
        }.onFailure(::reportFailure)
      }
      runCatching(finish)
    } catch (error: Throwable) {
      markFocusReplayFailed(store, claimed.eventId)
      if (isNetworkReplayableFocusAction(claimed.focusAction, claimed.taskId, claimed.targetIndex)) {
        runCatching {
          NanoflowWidgetFocusReplayWorker.schedule(context, claimed.ownerDeviceId, claimed.bindingGeneration)
        }.onFailure(::reportFailure)
      }
      runCatching(finish)
      if (error is CancellationException) throw error
      reportFailure(error)
    }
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

  private fun scheduleFocusReplayIfNeeded(context: Context, event: NanoflowWidgetReplayEvent) {
    if (event.ownerDeviceId == "unbound" || event.bindingGeneration < 1 ||
      event.appWidgetInstanceId.isNullOrBlank() ||
      !isNetworkReplayableFocusAction(event.focusAction, event.taskId, event.targetIndex)
    ) return
    runCatching {
      NanoflowWidgetFocusReplayWorker.schedule(context, event.ownerDeviceId, event.bindingGeneration)
    }.onFailure(::reportFailure)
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
