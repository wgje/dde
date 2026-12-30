package app.nanoflow.host

import android.appwidget.AppWidgetManager
import android.content.Context
import android.net.Uri
import java.security.MessageDigest
import java.util.ArrayDeque
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlin.coroutines.CoroutineContext

private const val BOOTSTRAP_QUEUE_CAPACITY_ERROR_TYPE = "BootstrapQueueCapacityExceeded"

internal class NanoflowWidgetBootstrapOwner internal constructor(
  internal val id: Long,
)

internal sealed interface NanoflowWidgetBootstrapOutcome {
  val generation: Long
  val fingerprint: String

  data class Completed(
    override val generation: Long,
    override val fingerprint: String,
    val accepted: Boolean,
    val appWidgetId: Int?,
    val ownerSelected: Boolean = false,
    val ownerRecoveryRequired: Boolean = false,
  ) : NanoflowWidgetBootstrapOutcome

  data class Failed(
    override val generation: Long,
    override val fingerprint: String,
    val exceptionType: String,
  ) : NanoflowWidgetBootstrapOutcome
}

/** Exact host widget named by one accepted callback; never inferred from the current Activity intent. */
internal data class NanoflowWidgetBootstrapConsumption(
  val accepted: Boolean,
  val appWidgetId: Int?,
  val bindingGeneration: Int?,
  val ownerSelected: Boolean = false,
  val ownerRecoveryRequired: Boolean = false,
  val renderTicket: NanoflowWidgetAuthoritativeRefreshTicket? = null,
) {
  companion object {
    fun accepted(
      appWidgetId: Int,
      bindingGeneration: Int,
      renderTicket: NanoflowWidgetAuthoritativeRefreshTicket? = null,
    ): NanoflowWidgetBootstrapConsumption =
      NanoflowWidgetBootstrapConsumption(
        accepted = true,
        appWidgetId = appWidgetId,
        bindingGeneration = bindingGeneration,
        renderTicket = renderTicket,
      )

    fun rejected(): NanoflowWidgetBootstrapConsumption =
      NanoflowWidgetBootstrapConsumption(
        accepted = false,
        appWidgetId = null,
        bindingGeneration = null,
      )

    fun ownerSelected(appWidgetId: Int): NanoflowWidgetBootstrapConsumption =
      NanoflowWidgetBootstrapConsumption(
        accepted = false,
        appWidgetId = appWidgetId,
        bindingGeneration = null,
        ownerSelected = true,
      )

    fun ownerRecovery(appWidgetId: Int): NanoflowWidgetBootstrapConsumption =
      NanoflowWidgetBootstrapConsumption(
        accepted = false,
        appWidgetId = appWidgetId,
        bindingGeneration = null,
        ownerRecoveryRequired = true,
      )
  }
}

/** Serializes process-local bootstrap persistence while Activity owners remain replaceable. */
internal class NanoflowWidgetBootstrapCoordinator<Request>(
  private val scope: CoroutineScope = CoroutineScope(SupervisorJob() + Dispatchers.Default),
  private val processingContext: CoroutineContext = Dispatchers.IO,
  private val deliveryContext: CoroutineContext = Dispatchers.Main.immediate,
  private val maxPendingRequests: Int = DEFAULT_MAX_PENDING_REQUESTS,
  private val fingerprint: (Request) -> String,
  private val reportFailure: (NanoflowWidgetBootstrapOutcome.Failed) -> Unit = {},
  private val consume: suspend (Request) -> NanoflowWidgetBootstrapConsumption,
) {
  private val lock = Any()
  private val pending = ArrayDeque<PendingRequest<Request>>()

  private var active: PendingRequest<Request>? = null
  private var attachedOwner: AttachedOwner? = null
  private var lastCompleted: CompletedRequest? = null
  private var workerRunning = false
  private var nextOwnerId = 0L
  private var nextGeneration = 0L
  private var latestGeneration = 0L

  init {
    require(maxPendingRequests > 0) { "maxPendingRequests must be positive" }
  }

  fun attach(deliver: (NanoflowWidgetBootstrapOutcome) -> Unit): NanoflowWidgetBootstrapOwner {
    return synchronized(lock) {
      val owner = NanoflowWidgetBootstrapOwner(++nextOwnerId)
      attachedOwner = AttachedOwner(owner = owner, deliver = deliver)
      owner
    }
  }

  fun detach(owner: NanoflowWidgetBootstrapOwner) {
    synchronized(lock) {
      if (attachedOwner?.owner == owner) {
        attachedOwner = null
      }
    }
  }

  fun submit(owner: NanoflowWidgetBootstrapOwner, request: Request): Long? {
    var generation = 0L
    var requestFingerprint = ""
    var immediateResult: ConsumptionResult? = null
    var shouldReportImmediateFailure = false
    var shouldStartWorker = false

    synchronized(lock) {
      if (attachedOwner?.owner != owner) {
        return null
      }

      generation = ++nextGeneration
      latestGeneration = generation
      requestFingerprint = fingerprint(request)

      val duplicate = active?.takeIf { it.fingerprint == requestFingerprint }
        ?: pending.firstOrNull { it.fingerprint == requestFingerprint }
      if (duplicate != null) {
        duplicate.ownerId = owner.id
        duplicate.generation = generation
        return generation
      }

      val completed = lastCompleted?.takeIf { it.fingerprint == requestFingerprint }
      if (completed != null) {
        immediateResult = completed.result
      } else {
        lastCompleted = null
        if (pending.size >= maxPendingRequests) {
          immediateResult = ConsumptionResult.Failed(BOOTSTRAP_QUEUE_CAPACITY_ERROR_TYPE)
          shouldReportImmediateFailure = true
        } else {
          pending.addLast(
            PendingRequest(
              request = request,
              fingerprint = requestFingerprint,
              ownerId = owner.id,
              generation = generation,
            ),
          )
          if (!workerRunning) {
            workerRunning = true
            shouldStartWorker = true
          }
        }
      }
    }

    immediateResult?.let { result ->
      val failure = result.toFailure(generation, requestFingerprint)
      if (shouldReportImmediateFailure && failure != null) {
        reportFailure(failure)
      }
      scheduleDelivery(owner.id, generation, requestFingerprint, result)
    }
    if (shouldStartWorker) {
      scope.launch { drainQueue() }
    }
    return generation
  }

  private suspend fun drainQueue() {
    while (true) {
      val current = synchronized(lock) {
        val next = pending.pollFirst()
        if (next == null) {
          active = null
          workerRunning = false
          return
        }
        active = next
        next
      }

      val result = try {
        ConsumptionResult.Completed(withContext(processingContext) { consume(current.request) })
      } catch (error: CancellationException) {
        throw error
      } catch (error: Throwable) {
        ConsumptionResult.Failed(error::class.simpleName ?: UNKNOWN_ERROR_TYPE)
      }

      val delivery = synchronized(lock) {
        active = null
        val generation = current.generation
        val ownerId = current.ownerId
        // A thrown operation can be retried with the original callback identity.
        // The durable nonce and binding fences still decide whether it can commit.
        if (generation == latestGeneration && result is ConsumptionResult.Completed) {
          lastCompleted = CompletedRequest(current.fingerprint, result)
        }
        Delivery(
          ownerId = ownerId,
          generation = generation,
          fingerprint = current.fingerprint,
          result = result,
        )
      }

      result.toFailure(delivery.generation, delivery.fingerprint)?.let(reportFailure)
      deliverIfCurrent(delivery)
    }
  }

  private fun scheduleDelivery(
    ownerId: Long,
    generation: Long,
    requestFingerprint: String,
    result: ConsumptionResult,
  ) {
    scope.launch {
      deliverIfCurrent(
        Delivery(
          ownerId = ownerId,
          generation = generation,
          fingerprint = requestFingerprint,
          result = result,
        ),
      )
    }
  }

  private suspend fun deliverIfCurrent(delivery: Delivery) {
    withContext(deliveryContext) {
      val target = synchronized(lock) {
        val owner = attachedOwner
        if (delivery.generation != latestGeneration || owner?.owner?.id != delivery.ownerId) {
          null
        } else {
          owner.deliver to delivery.result.toOutcome(delivery.generation, delivery.fingerprint)
        }
      }
      target?.let { (deliver, outcome) -> deliver(outcome) }
    }
  }

  private data class AttachedOwner(
    val owner: NanoflowWidgetBootstrapOwner,
    val deliver: (NanoflowWidgetBootstrapOutcome) -> Unit,
  )

  private data class PendingRequest<Request>(
    val request: Request,
    val fingerprint: String,
    var ownerId: Long,
    var generation: Long,
  )

  private data class CompletedRequest(
    val fingerprint: String,
    val result: ConsumptionResult,
  )

  private data class Delivery(
    val ownerId: Long,
    val generation: Long,
    val fingerprint: String,
    val result: ConsumptionResult,
  )

  private sealed interface ConsumptionResult {
    data class Completed(val consumption: NanoflowWidgetBootstrapConsumption) : ConsumptionResult
    data class Failed(val exceptionType: String) : ConsumptionResult

    fun toOutcome(generation: Long, fingerprint: String): NanoflowWidgetBootstrapOutcome {
      return when (this) {
        is Completed -> NanoflowWidgetBootstrapOutcome.Completed(
          generation = generation,
          fingerprint = fingerprint,
          accepted = consumption.accepted,
          appWidgetId = consumption.appWidgetId,
          ownerSelected = consumption.ownerSelected,
          ownerRecoveryRequired = consumption.ownerRecoveryRequired,
        )
        is Failed -> NanoflowWidgetBootstrapOutcome.Failed(
          generation = generation,
          fingerprint = fingerprint,
          exceptionType = exceptionType,
        )
      }
    }

    fun toFailure(
      generation: Long,
      fingerprint: String,
    ): NanoflowWidgetBootstrapOutcome.Failed? {
      return (this as? Failed)?.let { failure ->
        NanoflowWidgetBootstrapOutcome.Failed(
          generation = generation,
          fingerprint = fingerprint,
          exceptionType = failure.exceptionType,
        )
      }
    }
  }

  private companion object {
    const val DEFAULT_MAX_PENDING_REQUESTS = 32
    const val UNKNOWN_ERROR_TYPE = "UnknownBootstrapFailure"
  }
}

internal object NanoflowWidgetBootstrapProcessCoordinator {
  private val lock = Any()
  private val recoveryLock = Any()
  private val processScope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
  private var recoveryStarted = false

  @Volatile
  private var coordinator: NanoflowWidgetBootstrapCoordinator<Uri?>? = null

  fun attach(
    context: Context,
    deliver: (NanoflowWidgetBootstrapOutcome) -> Unit,
  ): NanoflowWidgetBootstrapOwner {
    val current = coordinator(context)
    startPendingRefreshRecovery(context.applicationContext)
    return current.attach(deliver)
  }

  /** Re-arms a binding whose process died before its targeted refresh was enqueued. */
  private fun startPendingRefreshRecovery(appContext: Context) {
    synchronized(recoveryLock) {
      if (recoveryStarted) return
      recoveryStarted = true
    }
    processScope.launch {
      runCatching {
        NanoflowWidgetTargetedRefresh.recoverPendingBootstrapRefreshes(appContext)
      }.onFailure { error ->
        if (error is CancellationException) throw error
        NanoflowWidgetTelemetry.warn(
          event = "widget_bootstrap_pending_recovery_failed",
          fields = mapOf("source" to "activity-attach"),
          error = error,
        )
        NanoflowSentry.captureBootstrapFailure(appContext, NanoflowWidgetBootstrapFailureStage.RECOVERY)
      }
    }
  }

  fun submit(owner: NanoflowWidgetBootstrapOwner, callbackUri: Uri?): Long? {
    return coordinator?.submit(owner, callbackUri)
  }

  fun detach(owner: NanoflowWidgetBootstrapOwner) {
    coordinator?.detach(owner)
  }

  private fun coordinator(context: Context): NanoflowWidgetBootstrapCoordinator<Uri?> {
    return coordinator ?: synchronized(lock) {
      coordinator ?: createCoordinator(context.applicationContext).also { coordinator = it }
    }
  }

  private fun createCoordinator(context: Context): NanoflowWidgetBootstrapCoordinator<Uri?> {
    val appContext = context.applicationContext
    val repository = NanoflowWidgetRepository(appContext)
    return NanoflowWidgetBootstrapCoordinator(
      fingerprint = ::bootstrapRequestFingerprint,
      reportFailure = { failure ->
        NanoflowWidgetTelemetry.warn(
          event = "widget_bootstrap_callback_consume_failed",
          fields = mapOf(
            "generation" to failure.generation,
            "requestFingerprint" to failure.fingerprint,
            "errorType" to failure.exceptionType,
          ),
        )
        if (failure.exceptionType != BOOTSTRAP_QUEUE_CAPACITY_ERROR_TYPE) {
          NanoflowSentry.captureBootstrapFailure(appContext, NanoflowWidgetBootstrapFailureStage.CONSUME)
        }
      },
      consume = { uri ->
        val consumption = repository.consumeBootstrapUri(uri)
        // The binding is committed before delivery, so schedule the first refresh here instead
        // of in the Activity; an Activity/process death must not drop it.
        if (consumption.accepted) {
          NanoflowWidgetTargetedRefresh.enqueueAcceptedBootstrapRefresh(
            appContext,
            consumption.appWidgetId,
            consumption.bindingGeneration,
            consumption.renderTicket?.bindingEpoch,
          )
          consumption.renderTicket?.let { ticket ->
            // The launcher can be slow to apply RemoteViews. The first summary and callback
            // delivery can proceed while the ticket fences this local render.
            processScope.launch { renderCommittedBinding(appContext, repository, ticket) }
          }
        }
        consumption
      },
    )
  }

  private suspend fun renderCommittedBinding(
    context: Context,
    repository: NanoflowWidgetRepository,
    ticket: NanoflowWidgetAuthoritativeRefreshTicket,
  ) {
    try {
      if (!NanoflowWidgetReceiver.hasInstalledWidgets(context, ticket.appWidgetId)) return
      val manager = AppWidgetManager.getInstance(context)
      NanoflowWidgetReceiver.renderAndApplyWidget(
        context,
        manager,
        repository,
        ticket.appWidgetId,
        authoritativeTicket = ticket,
        afterApply = {
          NanoflowWidgetTelemetry.info("widget_bootstrap_local_render_applied", mapOf("appWidgetId" to ticket.appWidgetId))
          NanoflowWidgetReceiver.notifyActionListsDataChanged(manager, ticket.appWidgetId)
        },
      )
    } catch (error: CancellationException) {
      throw error
    } catch (error: Exception) {
      NanoflowWidgetTelemetry.warn(
        "widget_bootstrap_local_render_failed",
        mapOf("appWidgetId" to ticket.appWidgetId),
        error,
      )
      NanoflowSentry.captureBootstrapFailure(context, NanoflowWidgetBootstrapFailureStage.RENDER)
    }
  }

  private fun bootstrapRequestFingerprint(uri: Uri?): String {
    val payload = NanoflowBootstrapContract.parseBootstrapPayload(uri)
    return if (payload == null) {
      buildNanoflowWidgetBootstrapFingerprint(
        bootstrapNonce = null,
        hostInstanceId = null,
        instanceId = null,
        deviceId = null,
        installationId = null,
        bindingGeneration = null,
        expiresAt = null,
        fallbackIdentity = uri?.toString() ?: NULL_CALLBACK_IDENTITY,
      )
    } else {
      buildNanoflowWidgetBootstrapFingerprint(
        bootstrapNonce = payload.bootstrapNonce,
        hostInstanceId = payload.hostInstanceId,
        instanceId = payload.instanceId,
        deviceId = payload.deviceId,
        installationId = payload.installationId,
        bindingGeneration = payload.bindingGeneration,
        expiresAt = payload.expiresAt,
        fallbackIdentity = null,
      )
    }
  }

  private const val NULL_CALLBACK_IDENTITY = "null-bootstrap-callback"
}

internal fun buildNanoflowWidgetBootstrapFingerprint(
  bootstrapNonce: String?,
  hostInstanceId: String?,
  instanceId: String?,
  deviceId: String?,
  installationId: String?,
  bindingGeneration: Int?,
  expiresAt: String?,
  fallbackIdentity: String?,
): String {
  val canonicalIdentity = listOf(
    "bootstrapNonce=${bootstrapNonce.orEmpty()}",
    "hostInstanceId=${hostInstanceId.orEmpty()}",
    "instanceId=${instanceId.orEmpty()}",
    "deviceId=${deviceId.orEmpty()}",
    "installationId=${installationId.orEmpty()}",
    "bindingGeneration=${bindingGeneration?.toString().orEmpty()}",
    "expiresAt=${expiresAt.orEmpty()}",
    "fallbackIdentity=${fallbackIdentity.orEmpty()}",
  ).joinToString(separator = "\u0000")
  return MessageDigest.getInstance("SHA-256")
    .digest(canonicalIdentity.toByteArray(Charsets.UTF_8))
    .joinToString(separator = "") { byte -> "%02x".format(byte.toInt() and 0xff) }
}
