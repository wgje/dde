package app.nanoflow.host

import android.appwidget.AppWidgetManager
import android.content.ComponentName
import android.content.Context
import android.os.Bundle
import java.util.concurrent.atomic.AtomicBoolean
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlin.coroutines.CoroutineContext

internal class NanoflowWidgetLifecycleCallbackAttemptScope(
  private val reportFailure: (Throwable) -> Unit,
) {
  suspend fun attempt(block: suspend () -> Unit) {
    try {
      block()
    } catch (error: Throwable) {
      reportFailure(error)
    }
  }
}

/** Process-local FIFO for short AppWidget lifecycle persistence and rendering work. */
internal class NanoflowWidgetLifecycleCallbackCoordinator(
  private val scope: CoroutineScope = CoroutineScope(SupervisorJob() + Dispatchers.Default),
  private val processingContext: CoroutineContext = Dispatchers.IO,
  private val reportFailure: (Throwable) -> Unit = {},
) {
  private val lock = Any()
  private val pending = ArrayDeque<PendingCallback>()
  private var workerRunning = false

  fun submit(
    work: suspend NanoflowWidgetLifecycleCallbackAttemptScope.() -> Unit,
    finish: () -> Unit,
  ) {
    val callback = PendingCallback(work, Completion(finish))
    val shouldStart = synchronized(lock) {
      pending.addLast(callback)
      if (workerRunning) {
        false
      } else {
        workerRunning = true
        true
      }
    }
    if (shouldStart) startWorker()
  }

  private fun startWorker() {
    try {
      scope.launch { drain() }
    } catch (error: Throwable) {
      val rejected = synchronized(lock) {
        workerRunning = false
        pending.toList().also { pending.clear() }
      }
      reportSafely(error)
      rejected.forEach { it.completion.finish(::reportSafely) }
    }
  }

  private suspend fun drain() {
    while (true) {
      val current = synchronized(lock) {
        val next = pending.removeFirstOrNull()
        if (next == null) workerRunning = false
        next
      } ?: return

      try {
        withContext(processingContext) {
          val attempts = NanoflowWidgetLifecycleCallbackAttemptScope(::reportSafely)
          try {
            current.work(attempts)
          } catch (error: Throwable) {
            reportSafely(error)
          }
        }
      } catch (error: Throwable) {
        reportSafely(error)
      } finally {
        current.completion.finish(::reportSafely)
      }
    }
  }

  private fun reportSafely(error: Throwable) {
    runCatching { reportFailure(error) }
  }

  private data class PendingCallback(
    val work: suspend NanoflowWidgetLifecycleCallbackAttemptScope.() -> Unit,
    val completion: Completion,
  )

  private class Completion(
    private val callback: () -> Unit,
  ) {
    private val finished = AtomicBoolean(false)

    fun finish(reportFailure: (Throwable) -> Unit) {
      if (!finished.compareAndSet(false, true)) return
      try {
        callback()
      } catch (error: Throwable) {
        reportFailure(error)
      }
    }
  }
}

internal object NanoflowWidgetLifecycleCallbackProcessCoordinator {
  internal var storeProviderForTest: ((Context) -> NanoflowWidgetStore)? = null
  internal var installedWidgetIdsProviderForTest: ((Context) -> Set<Int>)? = null
  internal var enqueueUninstallWorkerForTest: ((Context) -> Unit)? = null

  private val coordinator = NanoflowWidgetLifecycleCallbackCoordinator(
    reportFailure = { error ->
      NanoflowWidgetTelemetry.warn(
        event = "widget_lifecycle_callback_failed",
        fields = mapOf("errorType" to error.javaClass.simpleName),
        error = error,
      )
    },
  )

  fun submitUpdate(
    context: Context,
    appWidgetManager: AppWidgetManager,
    appWidgetIds: IntArray,
    finish: () -> Unit,
  ) {
    val appContext = context.applicationContext
    coordinator.submit(
      work = {
        appWidgetIds.forEach { widgetId ->
          processUpdate(appContext, appWidgetManager, widgetId)
        }
        attempt {
          NanoflowWidgetRefreshWorker.syncPeriodicRefresh(
            appContext,
            NanoflowWidgetReceiver.hasInstalledWidgets(appContext),
          )
        }
        attempt { NanoflowWidgetRefreshWorker.enqueue(appContext, reason = "receiver-update") }
      },
      finish = finish,
    )
  }

  fun submitOptionsChanged(
    context: Context,
    appWidgetManager: AppWidgetManager,
    appWidgetId: Int,
    newOptions: Bundle,
    finish: () -> Unit,
  ) {
    val appContext = context.applicationContext
    coordinator.submit(
      work = {
        processOptionsChanged(appContext, appWidgetManager, appWidgetId, newOptions)
        attempt {
          NanoflowWidgetRefreshWorker.syncPeriodicRefresh(
            appContext,
            NanoflowWidgetReceiver.hasInstalledWidgets(appContext),
          )
        }
        attempt {
          NanoflowWidgetRefreshWorker.enqueue(appContext, reason = "receiver-options-changed")
        }
      },
      finish = finish,
    )
  }

  fun submitDeleted(
    context: Context,
    appWidgetIds: IntArray,
    hasWidgetsRemaining: Boolean,
    finish: () -> Unit,
  ) {
    val appContext = context.applicationContext
    coordinator.submit(
      work = {
        val attempts = mutableListOf<DeletedWidgetAttempt>()
        var allDeleted = true
        var capturedNewIntent = false
        appWidgetIds.forEach { widgetId ->
          val attempt = captureDeleted(appContext, widgetId)
          if (attempt == null) {
            allDeleted = false
          } else {
            if (attempt.captured) capturedNewIntent = true
            if (attempt.blocked) {
              allDeleted = false
            } else {
              attempts += attempt
            }
          }
        }

        // Capture any missed incarnation before retirement clears the binding. This still happens
        // before the single batch append, so one Worker sees every intent captured by this callback.
        val installedNow = installedWidgetIds(appContext)
        var allowedToClearAll = false
        if (allDeleted && installedNow.isEmpty()) {
          attempt {
            val store = lifecycleStore(appContext)
            allowedToClearAll = prepareKnownUninstalls(appContext, store) {
              capturedNewIntent = true
            }
          }
        }

        // One batch owns one append. Recovery remains the KEEP path for a persisted intent whose
        // enqueue was lost before this callback could commit it.
        if (capturedNewIntent) attempt { enqueueUninstallWorker(appContext) }

        // Retire only after the durable intent is visible to the scheduler. A failed retirement
        // never falls back to a whole-state clear for another widget.
        attempts.forEach { attempt ->
          if (retireDeleted(appContext, attempt)) {
            attempt { logDeletedInstance(attempt.instanceId, attempt.widgetId) }
          } else {
            allDeleted = false
          }
        }
        if (allDeleted && installedNow.isEmpty() && allowedToClearAll) {
          attempt {
            lifecycleStore(appContext).clearAllWidgetState(clearPendingPushToken = true) {
              installedWidgetIds(appContext).isNotEmpty()
            }
          }
        }
        attempt {
          val keepPeriodicRefresh = installedNow.isNotEmpty() ||
            NanoflowWidgetUninstallOutbox(appContext).hasOpen()
          NanoflowWidgetRefreshWorker.syncPeriodicRefresh(appContext, keepPeriodicRefresh)
        }
      },
      finish = finish,
    )
  }

  fun submitDisabled(
    context: Context,
    finish: () -> Unit,
  ) {
    val appContext = context.applicationContext
    coordinator.submit(
      work = {
        attempt { NanoflowWidgetTelemetry.info("widget_instance_uninstall_all") }
        var allowedToClearAll = false
        var capturedNewIntent = false
        attempt {
          val store = lifecycleStore(appContext)
          allowedToClearAll = prepareKnownUninstalls(appContext, store) {
            capturedNewIntent = true
          }
        }
        // Schedule the durable intent before retirement so a later clear failure cannot lose it.
        if (capturedNewIntent) attempt { enqueueUninstallWorker(appContext) }
        if (allowedToClearAll) {
          attempt {
            lifecycleStore(appContext).clearAllWidgetState(clearPendingPushToken = true) {
              installedWidgetIds(appContext).isNotEmpty()
            }
          }
        }
        attempt {
          val keepPeriodicRefresh = NanoflowWidgetUninstallOutbox(appContext).hasOpen()
          NanoflowWidgetRefreshWorker.syncPeriodicRefresh(appContext, keepPeriodicRefresh)
        }
      },
      finish = finish,
    )
  }

  /**
   * Re-evaluates the 15-minute periodic refresh after the uninstall drain settles. The lifecycle
   * FIFO serializes this with widget placement/binding callbacks, so a widget installed
   * concurrently cannot lose its periodic wake.
   */
  suspend fun settleUninstallPeriodicRefresh(context: Context) {
    val appContext = context.applicationContext
    val finished = CompletableDeferred<Unit>()
    coordinator.submit(
      work = {
        attempt {
          val keepPeriodicRefresh = installedWidgetIds(appContext).isNotEmpty() ||
            NanoflowWidgetUninstallOutbox(appContext).hasOpen()
          NanoflowWidgetRefreshWorker.syncPeriodicRefresh(appContext, keepPeriodicRefresh)
        }
      },
      finish = { finished.complete(Unit) },
    )
    finished.await()
  }

  private suspend fun NanoflowWidgetLifecycleCallbackAttemptScope.processUpdate(
    context: Context,
    appWidgetManager: AppWidgetManager,
    widgetId: Int,
  ) {
    var existingInstanceId: String? = null
    var instanceId: String? = null
    var sizeBucket: String? = null
    var repository: NanoflowWidgetRepository? = null
    attempt {
      val store = NanoflowWidgetStore(context)
      repository = NanoflowWidgetRepository(context)
      existingInstanceId = store.readInstanceId(widgetId)
      instanceId = store.ensureInstanceId(widgetId)
      sizeBucket = resolveSizeBucket(appWidgetManager.getAppWidgetOptions(widgetId))
      store.persistSizeBucket(widgetId, requireNotNull(sizeBucket))
    }
    val readyRepository = repository ?: return
    attempt {
      NanoflowWidgetTelemetry.info(
        if (existingInstanceId == null) "widget_instance_install" else "widget_instance_update",
        mapOf(
          "appWidgetId" to widgetId,
          "instanceId" to NanoflowWidgetTelemetry.redactId(instanceId),
          "sizeBucket" to sizeBucket,
        ),
      )
    }
    attempt {
      NanoflowWidgetReceiver.renderAndApplyWidget(
        context,
        appWidgetManager,
        readyRepository,
        widgetId,
      )
    }
    attempt { NanoflowWidgetReceiver.notifyActionListsDataChanged(appWidgetManager, widgetId) }
  }

  private suspend fun NanoflowWidgetLifecycleCallbackAttemptScope.processOptionsChanged(
    context: Context,
    appWidgetManager: AppWidgetManager,
    appWidgetId: Int,
    newOptions: Bundle,
  ) {
    var instanceId: String? = null
    var sizeBucket: String? = null
    var repository: NanoflowWidgetRepository? = null
    attempt {
      val store = NanoflowWidgetStore(context)
      repository = NanoflowWidgetRepository(context)
      instanceId = store.readInstanceId(appWidgetId)
      sizeBucket = resolveSizeBucket(newOptions)
      store.persistSizeBucket(appWidgetId, requireNotNull(sizeBucket))
    }
    val readyRepository = repository ?: return
    attempt {
      NanoflowWidgetTelemetry.info(
        "widget_instance_resized",
        mapOf(
          "appWidgetId" to appWidgetId,
          "instanceId" to NanoflowWidgetTelemetry.redactId(instanceId),
          "sizeBucket" to sizeBucket,
        ),
      )
    }
    attempt {
      NanoflowWidgetReceiver.renderAndApplyWidget(
        context,
        appWidgetManager,
        readyRepository,
        appWidgetId,
      )
    }
    attempt { NanoflowWidgetReceiver.notifyActionListsDataChanged(appWidgetManager, appWidgetId) }
  }

  private data class DeletedWidgetAttempt(
    val widgetId: Int,
    val store: NanoflowWidgetStore?,
    val instanceId: String?,
    val blocked: Boolean,
    val captured: Boolean,
  )

  private suspend fun NanoflowWidgetLifecycleCallbackAttemptScope.captureDeleted(
    context: Context,
    widgetId: Int,
  ): DeletedWidgetAttempt? {
    if (widgetId in installedWidgetIds(context)) {
      attempt {
        NanoflowWidgetTelemetry.info(
          "widget_instance_uninstall_skipped",
          mapOf("appWidgetId" to widgetId, "reason" to "still-installed"),
        )
      }
      return null
    }
    var instanceId: String? = null
    var store: NanoflowWidgetStore? = null
    var captured = false
    var blocked = false
    attempt {
      val readyStore = lifecycleStore(context)
      store = readyStore
      val vault = NanoflowWidgetUninstallVault.forContext(context)
      instanceId = readyStore.readInstanceId(widgetId)
      val outbox = NanoflowWidgetUninstallOutbox(context)
      val existingIntent = instanceId?.let { expected ->
        outbox.read().firstOrNull {
          it.appWidgetId == widgetId && it.instanceId == expected &&
            it.status in WIDGET_UNINSTALL_OPEN_STATUSES
        }
      }
      if (existingIntent == null) {
        when (val preparation = readyStore.prepareUninstallForDeletion(widgetId, vault)) {
          is NanoflowWidgetUninstallPreparation.Ready -> {
            captured = outbox.put(preparation.capture.intent)
            try {
              readyStore.persistUninstallCredential(
                preparation.capture.intent.operationId,
                preparation.capture.credential,
                vault,
              )
            } catch (error: CancellationException) {
              throw error
            } catch (error: Throwable) {
              blocked = true
              NanoflowWidgetTelemetry.warn("widget_uninstall_capture_incomplete", error = error)
            }
            if (captured && !blocked) {
              NanoflowWidgetTelemetry.info(
                "widget_uninstall_captured",
                mapOf(
                  "appWidgetId" to widgetId,
                  "operationId" to NanoflowWidgetTelemetry.redactId(preparation.capture.intent.operationId),
                ),
              )
            }
          }
          is NanoflowWidgetUninstallPreparation.LocalOnly -> NanoflowWidgetTelemetry.info(
            "widget_uninstall_local_only",
            mapOf("appWidgetId" to widgetId, "reason" to preparation.reason),
          )
          NanoflowWidgetUninstallPreparation.Blocked -> {
            NanoflowWidgetTelemetry.warn(
              "widget_uninstall_capture_blocked",
              mapOf("appWidgetId" to widgetId),
            )
            blocked = true
          }
        }
      }
    }
    return DeletedWidgetAttempt(widgetId, store, instanceId, blocked, captured)
  }

  private suspend fun retireDeleted(
    context: Context,
    attempt: DeletedWidgetAttempt,
  ): Boolean {
    if (attempt.blocked) return false
    val store = attempt.store ?: return false
    return retireLocalStateIfExact(context, store, attempt.widgetId, attempt.instanceId)
  }

  private fun logDeletedInstance(instanceId: String?, widgetId: Int) {
    NanoflowWidgetTelemetry.info(
      "widget_instance_uninstall",
      mapOf(
        "appWidgetId" to widgetId,
        "instanceId" to NanoflowWidgetTelemetry.redactId(instanceId),
      ),
    )
  }

  /** Captures intents for instances whose delete callback was missed before a whole-state clear. */
  private suspend fun NanoflowWidgetLifecycleCallbackAttemptScope.prepareKnownUninstalls(
    context: Context,
    store: NanoflowWidgetStore,
    onCaptured: () -> Unit,
  ): Boolean {
    val outbox = NanoflowWidgetUninstallOutbox(context)
    val vault = NanoflowWidgetUninstallVault.forContext(context)
    val installed = installedWidgetIds(context)
    for (widgetId in store.knownWidgetIds()) {
      if (widgetId in installed) continue
      val instanceId = store.readInstanceId(widgetId) ?: continue
      if (outbox.read().any {
          it.appWidgetId == widgetId && it.instanceId == instanceId &&
            it.status in WIDGET_UNINSTALL_OPEN_STATUSES
        }
      ) {
        continue
      }
      when (val preparation = store.prepareUninstallForDeletion(widgetId, vault)) {
        is NanoflowWidgetUninstallPreparation.Ready -> {
          if (outbox.put(preparation.capture.intent)) onCaptured()
          store.persistUninstallCredential(
            preparation.capture.intent.operationId,
            preparation.capture.credential,
            vault,
          )
        }
        is NanoflowWidgetUninstallPreparation.LocalOnly -> Unit
        NanoflowWidgetUninstallPreparation.Blocked -> return false
      }
    }
    return true
  }

  /** The store re-checks host absence and the exact instance under its binding lock. */
  private suspend fun retireLocalStateIfExact(
    context: Context,
    store: NanoflowWidgetStore,
    widgetId: Int,
    expectedInstanceId: String?,
  ): Boolean {
    if (expectedInstanceId == null) return true
    return store.clearWidgetState(widgetId, expectedInstanceId) {
      widgetId in installedWidgetIds(context)
    }
  }

  private fun lifecycleStore(context: Context): NanoflowWidgetStore =
    storeProviderForTest?.invoke(context) ?: NanoflowWidgetStore(context)

  private fun installedWidgetIds(context: Context): Set<Int> {
    installedWidgetIdsProviderForTest?.let { return it(context) }
    val manager = AppWidgetManager.getInstance(context)
    val component = ComponentName(context, NanoflowWidgetReceiver::class.java)
    return manager.getAppWidgetIds(component).toSet()
  }

  private fun enqueueUninstallWorker(context: Context) {
    try {
      enqueueUninstallWorkerForTest?.invoke(context) ?: NanoflowWidgetUninstallWorker.enqueue(context)
    } catch (error: Throwable) {
      NanoflowWidgetTelemetry.warn("widget_uninstall_worker_enqueue_failed", error = error)
    }
  }

  private fun resolveSizeBucket(options: Bundle): String {
    val minWidth = options.getInt(AppWidgetManager.OPTION_APPWIDGET_MIN_WIDTH, 0)
    val minHeight = options.getInt(AppWidgetManager.OPTION_APPWIDGET_MIN_HEIGHT, 0)
    return when {
      minHeight >= 200 -> "4x3"
      minWidth >= 220 || minHeight >= 120 -> "4x2"
      else -> "2x2"
    }
  }
}
