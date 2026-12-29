package app.nanoflow.host

import android.appwidget.AppWidgetManager
import android.content.Context
import android.content.Intent
import android.widget.Toast
import androidx.datastore.preferences.core.stringPreferencesKey
import java.time.Instant
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

internal fun gateSelectedEntryIdKey(id: Int) = stringPreferencesKey("instance.$id.gateSelectedEntryId")

internal data class WidgetBlackBoxOptimisticSnapshot(
  val source: NanoflowWidgetOptimisticSummarySnapshot,
  val selectedEntryId: String?,
)

data class WidgetBlackBoxOptimisticPatch(
  val blackBox: WidgetBlackBoxSummary,
  val nextSelectedEntryId: String?,
)

internal fun hasActionableOptimisticGateEntry(
  blackBox: WidgetBlackBoxSummary,
  privacyMode: Boolean,
  now: Instant = Instant.now(),
): Boolean {
  if (blackBox.pendingCount <= 0) return true
  return resolveRenderableGateEntriesForBlackBox(blackBox, privacyMode, now)
    .firstOrNull { preview -> isActionableOptimisticGatePreview(preview, privacyMode) } != null
}

internal fun isActionableOptimisticGatePreview(preview: WidgetGatePreview, privacyMode: Boolean): Boolean {
  if (preview.entryId.isNullOrBlank()) return false
  return privacyMode || !preview.content.isNullOrBlank()
}

internal fun preferRicherGatePreviewForBlackBox(
  current: WidgetGatePreview,
  candidate: WidgetGatePreview,
): WidgetGatePreview {
  return if (gatePreviewRichnessForBlackBox(candidate) >= gatePreviewRichnessForBlackBox(current)) candidate else current
}

internal fun gatePreviewRichnessForBlackBox(preview: WidgetGatePreview): Int {
  var score = 0
  if (!preview.entryId.isNullOrBlank()) score += 8
  if (!preview.content.isNullOrBlank()) score += 4
  if (!preview.createdAt.isNullOrBlank()) score += 2
  if (!preview.projectTitle.isNullOrBlank()) score += 1
  return score
}

internal fun areSameGatePreview(left: WidgetGatePreview, right: WidgetGatePreview): Boolean {
  val leftEntryId = left.entryId?.takeIf { it.isNotBlank() }
  val rightEntryId = right.entryId?.takeIf { it.isNotBlank() }
  if (leftEntryId != null && rightEntryId != null) return leftEntryId == rightEntryId
  return left.content == right.content && left.createdAt == right.createdAt && left.projectId == right.projectId
}

/**
 * 小组件大门按钮执行器。
 *
 * Gate 的「已读 / 完成」必须直接在 widget 内完成，不应先打开 TWA。该 handler 同时服务：
 * - Activity-backed PendingIntent：避开 MIUI / HyperOS 对 widget broadcast 的静默吞噬。
 * - 旧版本 broadcast 模板：已安装旧 hostView 在下一次完整重绘前仍可被兼容处理。
 */
object NanoflowWidgetGateActionHandler {
  suspend fun handleWithDurableReplay(context: Context, appWidgetId: Int, intent: Intent) =
    NanoflowWidgetDurableReplayCoordinator.submitGateAction(context, appWidgetId, intent)

  /** Test seam: receiver/worker must not use it in production; null means the real transport. */
  internal var remoteActionForTest: (suspend (NanoflowWidgetReplayEvent) -> WidgetGateDelivery)? = null
  internal var optimisticActionForTest: (suspend (Int, String, BlackBoxEntryAction, NanoflowWidgetReplayEvent) -> WidgetOptimisticResult<WidgetBlackBoxOptimisticSnapshot>)? = null

  internal suspend fun handle(context: Context, appWidgetId: Int, intent: Intent, event: NanoflowWidgetReplayEvent): WidgetGateDelivery {
    val appContext = context.applicationContext
    val gateAction = intent.getStringExtra(NanoflowWidgetActionFactory.EXTRA_GATE_ACTION)
    val entryAction = when (gateAction) {
      NanoflowWidgetActionFactory.GATE_ACTION_READ -> BlackBoxEntryAction.READ
      NanoflowWidgetActionFactory.GATE_ACTION_COMPLETE -> BlackBoxEntryAction.COMPLETE
      else -> null
    }
    if (entryAction == null) {
      NanoflowWidgetTelemetry.warn(
        "widget_click_gate_action_invalid",
        mapOf(
          "appWidgetId" to appWidgetId,
          "gateAction" to (gateAction ?: "missing"),
        ),
      )
      appContext.startActivity(
        NanoflowTwaLauncherActivity.intentForWidget(
          context = appContext,
          appWidgetId = appWidgetId,
          launchIntent = NanoFlowLaunchIntent.OPEN_FOCUS_TOOLS,
        ),
      )
      return WidgetGateDelivery.REJECTED
    }

    val repository = NanoflowWidgetRepository(appContext)

    // Replay must keep the captured target; resolving against a newer cache could act on another entry.
    val store = NanoflowWidgetStore(appContext)
    val fillInEntryId = event.entryId?.takeIf { it.isNotBlank() }
    val cached = runCatching {
      store.readSummary(appWidgetId)
    }.getOrNull()
    val displayedGateEntries = cached?.let {
      runCatching {
        repository.resolveDisplayedGateEntries(appWidgetId, it)
      }.getOrDefault(emptyList())
    }.orEmpty()
    val entryId = fillInEntryId

    NanoflowWidgetTelemetry.info(
      "widget_click_gate_action",
      mapOf(
        "appWidgetId" to appWidgetId,
        "gateAction" to entryAction.wireValue,
        "hasEntryId" to !entryId.isNullOrBlank(),
        "entryIdSource" to "durable-event",
        "mode" to "local-first",
      ),
    )

    if (entryId.isNullOrBlank()) {
      NanoflowWidgetTelemetry.warn(
        "widget_click_gate_action_skipped_no_entry",
        mapOf(
          "appWidgetId" to appWidgetId,
          "gateAction" to entryAction.wireValue,
        ),
      )
      withContext(Dispatchers.Main) {
        Toast.makeText(appContext, "大门暂无待处理条目", Toast.LENGTH_SHORT).show()
      }
      NanoflowWidgetRefreshWorker.enqueue(appContext, reason = "gate-action-${entryAction.wireValue}-empty")
      return WidgetGateDelivery.REJECTED
    }

    val currentTargetPreview = displayedGateEntries.firstOrNull { it.entryId == entryId }
      ?: cached?.blackBox?.previews?.firstOrNull { it.entryId == entryId }
      ?: cached?.blackBox?.gatePreview?.takeIf { it.entryId == entryId && it.valid }
    if (entryAction == BlackBoxEntryAction.READ && currentTargetPreview?.isRead == true) {
      NanoflowWidgetTelemetry.info(
        "widget_click_gate_action_repeat_read",
        mapOf(
          "appWidgetId" to appWidgetId,
          "entryId" to NanoflowWidgetTelemetry.redactId(entryId),
        ),
      )
    }

    val optimisticResult = runCatching {
      optimisticActionForTest?.invoke(appWidgetId, entryId, entryAction, event)
        ?: repository.applyOptimisticBlackBoxAction(appWidgetId, entryId, entryAction, event)
    }.onFailure { error ->
      NanoflowWidgetTelemetry.warn(
        "widget_click_gate_action_optimistic_failed",
        mapOf(
          "appWidgetId" to appWidgetId,
          "gateAction" to entryAction.wireValue,
          "entryId" to NanoflowWidgetTelemetry.redactId(entryId),
        ),
        error,
      )
    }.getOrDefault(WidgetOptimisticResult.CurrentNoSnapshot)

    val optimisticSnapshot = when (optimisticResult) {
      is WidgetOptimisticResult.Committed -> optimisticResult.snapshot
      WidgetOptimisticResult.CurrentNoSnapshot, WidgetOptimisticResult.RejectedStale -> null
    }

    if (optimisticSnapshot != null) {
      runCatching {
        renderCurrentWidget(appContext, repository, appWidgetId, optimisticSnapshot.source.ticket)
      }.onFailure { error ->
        NanoflowWidgetTelemetry.warn(
          "widget_click_gate_action_local_render_failed",
          mapOf(
            "appWidgetId" to appWidgetId,
            "gateAction" to entryAction.wireValue,
            "phase" to "optimistic",
          ),
          error,
        )
      }
    }

    return submitRemoteAction(
      context = appContext,
      appWidgetId = appWidgetId,
      entryId = entryId,
      entryAction = entryAction,
      optimisticSnapshot = optimisticSnapshot,
      event = event,
    )
  }

  private suspend fun submitRemoteAction(
    context: Context,
    appWidgetId: Int,
    entryId: String,
    entryAction: BlackBoxEntryAction,
    optimisticSnapshot: WidgetBlackBoxOptimisticSnapshot?,
    event: NanoflowWidgetReplayEvent,
  ): WidgetGateDelivery {
    val appContext = context.applicationContext
    val repository = NanoflowWidgetRepository(appContext)

    val delivery = runCatching {
      remoteActionForTest?.invoke(event) ?: repository.markBlackBoxEntry(
        appWidgetId,
        entryId,
        entryAction,
        event.ownerDeviceId,
        event.operationId,
        event.bindingGeneration,
        event,
      )
    }.getOrElse { error ->
      if (error is CancellationException) throw error
      WidgetGateDelivery.RETRY
    }

    if (delivery == WidgetGateDelivery.CONFIRMED) {
      if (optimisticSnapshot == null) {
        // 无法做乐观补丁时，在后台拉一轮权威 summary；正常缓存命中路径不等待网络。
        runCatching {
          var committedTicket: NanoflowWidgetAuthoritativeRefreshTicket? = null
          repository.refreshSummary(appWidgetId, onCommitted = { committedTicket = it })
          committedTicket?.let { renderCurrentWidget(appContext, repository, appWidgetId, it) }
        }.onFailure { error ->
          if (error is CancellationException) throw error
          NanoflowWidgetTelemetry.warn(
            "widget_click_gate_action_local_render_failed",
            mapOf(
              "appWidgetId" to appWidgetId,
              "gateAction" to entryAction.wireValue,
              "phase" to "post-success",
            ),
            error,
          )
        }
      }
      if (entryAction == BlackBoxEntryAction.READ) {
        NanoflowWidgetRefreshWorker.scheduleGateReadCooldownRefresh(appContext, appWidgetId)
      }
      NanoflowWidgetRefreshWorker.enqueue(appContext, reason = "gate-action-${entryAction.wireValue}")
      return delivery
    }
    if (delivery == WidgetGateDelivery.RETRY) return delivery

    val reportRemoteFailure = {
      NanoflowWidgetTelemetry.warn(
        "widget_click_gate_action_remote_failure",
        mapOf(
          "appWidgetId" to appWidgetId,
          "gateAction" to entryAction.wireValue,
          "entryId" to NanoflowWidgetTelemetry.redactId(entryId),
        ),
      )
    }
    if (optimisticSnapshot == null) reportRemoteFailure()
    else optimisticSnapshot.source.ticket.commitIfCurrent(reportRemoteFailure)
    val rollbackResult = optimisticSnapshot?.let { snapshot ->
      runCatching {
        repository.rollbackOptimisticBlackBoxAction(appWidgetId, snapshot).also { result ->
          if (result is WidgetOptimisticResult.Committed) {
            renderCurrentWidget(appContext, repository, appWidgetId, snapshot.source.ticket)
          }
        }
      }.onFailure { error ->
        NanoflowWidgetTelemetry.warn(
          "widget_click_gate_action_rollback_failed",
          mapOf(
            "appWidgetId" to appWidgetId,
            "gateAction" to entryAction.wireValue,
            "entryId" to NanoflowWidgetTelemetry.redactId(entryId),
          ),
          error,
        )
      }.getOrDefault(WidgetOptimisticResult.Committed(Unit))
    } ?: WidgetOptimisticResult.Committed(Unit)
    if (rollbackResult === WidgetOptimisticResult.RejectedStale) return WidgetGateDelivery.REJECTED
    withContext(Dispatchers.Main) {
      Toast.makeText(appContext, "操作未同步，请打开应用检查", Toast.LENGTH_SHORT).show()
    }
    NanoflowWidgetRefreshWorker.enqueue(appContext, reason = "gate-action-${entryAction.wireValue}-rejected")
    return WidgetGateDelivery.REJECTED
  }

  /** Local-only receiver presentation helper; callers must not perform network I/O. */
  internal suspend fun renderOptimistic(context: Context, repository: NanoflowWidgetRepository, appWidgetId: Int, snapshot: WidgetBlackBoxOptimisticSnapshot) =
    renderCurrentWidget(context, repository, appWidgetId, snapshot.source.ticket)

  private suspend fun renderCurrentWidget(
    context: Context,
    repository: NanoflowWidgetRepository,
    appWidgetId: Int,
    authoritativeTicket: NanoflowWidgetAuthoritativeRefreshTicket?,
  ) {
    val appWidgetManager = AppWidgetManager.getInstance(context)
    NanoflowWidgetReceiver.renderAndApplyWidget(
      context,
      appWidgetManager,
      repository,
      appWidgetId,
      partialUpdate = true,
      authoritativeTicket = authoritativeTicket,
      afterApply = {
        NanoflowWidgetReceiver.notifyActionListsDataChanged(appWidgetManager, appWidgetId)
      },
    )
  }
}
