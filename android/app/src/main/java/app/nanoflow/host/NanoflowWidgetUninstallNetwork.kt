package app.nanoflow.host

import android.content.Context
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.os.Build
import java.net.HttpURLConnection
import java.util.concurrent.Callable
import java.util.concurrent.ExecutionException
import java.util.concurrent.ExecutorService
import java.util.concurrent.Future
import java.util.concurrent.RejectedExecutionException
import java.util.concurrent.SynchronousQueue
import java.util.concurrent.ThreadFactory
import java.util.concurrent.ThreadPoolExecutor
import java.util.concurrent.TimeUnit
import java.util.concurrent.TimeoutException
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReference
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.runInterruptible

internal const val WIDGET_UNINSTALL_HTTP_BOUND_MS = 20_000L

private fun daemonThreadFactory(prefix: String): ThreadFactory =
  ThreadFactory { task -> Thread(task, prefix).apply { isDaemon = true } }

private val sharedUninstallHttpExecutor: ExecutorService = ThreadPoolExecutor(
  1,
  1,
  0L,
  TimeUnit.MILLISECONDS,
  SynchronousQueue(),
  daemonThreadFactory("nanoflow-uninstall-http"),
  ThreadPoolExecutor.AbortPolicy(),
)

private val sharedUninstallHttpCleanupExecutor: ExecutorService = ThreadPoolExecutor(
  1,
  1,
  0L,
  TimeUnit.MILLISECONDS,
  SynchronousQueue(),
  daemonThreadFactory("nanoflow-uninstall-http-cleanup"),
  ThreadPoolExecutor.AbortPolicy(),
)

internal enum class NanoflowWidgetUninstallVpnUnderlying {
  NOT_VPN,
  VALIDATED_PHYSICAL,
  KNOWN_NO_PHYSICAL,
  UNKNOWN,
}

internal data class NanoflowWidgetUninstallNetworkSnapshot(
  val network: Network,
  val hasInternet: Boolean,
  val isValidated: Boolean,
  val isVpn: Boolean,
  val vpnUnderlying: NanoflowWidgetUninstallVpnUnderlying = NanoflowWidgetUninstallVpnUnderlying.NOT_VPN,
)

/** API 31+ refinement; an empty/unknown public view stays ambiguous and is still allowed. */
internal fun classifyVpnUnderlyingReadiness(
  apiLevel: Int,
  totalNetworkCount: Int,
  physicalNetworkCount: Int,
  hasValidatedPhysical: Boolean,
  capabilitiesUnknown: Boolean,
): NanoflowWidgetUninstallVpnUnderlying {
  if (apiLevel < 31 || capabilitiesUnknown || totalNetworkCount <= 0) {
    return NanoflowWidgetUninstallVpnUnderlying.UNKNOWN
  }
  if (physicalNetworkCount <= 0) return NanoflowWidgetUninstallVpnUnderlying.KNOWN_NO_PHYSICAL
  if (hasValidatedPhysical) return NanoflowWidgetUninstallVpnUnderlying.VALIDATED_PHYSICAL
  return NanoflowWidgetUninstallVpnUnderlying.UNKNOWN
}

private fun resolveVpnUnderlying(manager: ConnectivityManager, activeNetwork: Network): NanoflowWidgetUninstallVpnUnderlying {
  if (Build.VERSION.SDK_INT < 31) return NanoflowWidgetUninstallVpnUnderlying.UNKNOWN
  val networks = try {
    manager.allNetworks
  } catch (_: Throwable) {
    return NanoflowWidgetUninstallVpnUnderlying.UNKNOWN
  }
  if (networks.isEmpty()) return NanoflowWidgetUninstallVpnUnderlying.UNKNOWN
  var physicalCount = 0
  var validatedPhysical = false
  var capabilitiesUnknown = false
  for (network in networks) {
    if (network == activeNetwork) continue
    val capabilities = try {
      manager.getNetworkCapabilities(network)
    } catch (_: Throwable) {
      null
    }
    if (capabilities == null) {
      capabilitiesUnknown = true
      continue
    }
    if (capabilities.hasTransport(NetworkCapabilities.TRANSPORT_VPN) ||
      !capabilities.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_VPN)
    ) continue
    physicalCount += 1
    if (capabilities.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET) &&
      capabilities.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED)
    ) validatedPhysical = true
  }
  return classifyVpnUnderlyingReadiness(
    apiLevel = Build.VERSION.SDK_INT,
    totalNetworkCount = networks.size,
    physicalNetworkCount = physicalCount,
    hasValidatedPhysical = validatedPhysical,
    capabilitiesUnknown = capabilitiesUnknown,
  )
}

internal fun NanoflowWidgetUninstallNetworkSnapshot.isReady(): Boolean =
  hasInternet && isValidated && (!isVpn || vpnUnderlying != NanoflowWidgetUninstallVpnUnderlying.KNOWN_NO_PHYSICAL)

internal fun captureValidatedDefaultNetwork(context: Context): NanoflowWidgetUninstallNetworkSnapshot? {
  val manager = context.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager ?: return null
  val network = manager.activeNetwork ?: return null
  val capabilities = manager.getNetworkCapabilities(network) ?: return null
  if (!capabilities.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET) ||
    !capabilities.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED)
  ) return null
  val isVpn = capabilities.hasTransport(NetworkCapabilities.TRANSPORT_VPN)
  return NanoflowWidgetUninstallNetworkSnapshot(
    network = network,
    hasInternet = true,
    isValidated = true,
    isVpn = isVpn,
    vpnUnderlying = if (isVpn) resolveVpnUnderlying(manager, network) else NanoflowWidgetUninstallVpnUnderlying.NOT_VPN,
  )
}

internal fun hasValidatedDefaultNetwork(context: Context): Boolean =
  captureValidatedDefaultNetwork(context)?.isReady() == true

internal fun isSnapshotCurrent(
  context: Context,
  expected: NanoflowWidgetUninstallNetworkSnapshot?,
): Boolean {
  if (expected == null) return true
  return isSnapshotIdentityCurrent(expected, captureValidatedDefaultNetwork(context))
}

internal fun isSnapshotIdentityCurrent(
  expected: NanoflowWidgetUninstallNetworkSnapshot,
  current: NanoflowWidgetUninstallNetworkSnapshot?,
): Boolean = current != null && current.network == expected.network && current.isReady()

internal fun logUninstallNetworkGate(
  stage: String,
  snapshot: NanoflowWidgetUninstallNetworkSnapshot?,
  matches: Boolean,
) {
  NanoflowWidgetTelemetry.info(
    "widget_uninstall_network_gate",
    linkedMapOf(
      "stage" to stage,
      "available" to (snapshot != null),
      "validated" to (snapshot?.isValidated == true),
      "vpn" to (snapshot?.isVpn == true),
      "vpnUnderlying" to (snapshot?.vpnUnderlying?.name ?: "unknown"),
      "matches" to matches,
    ),
  )
}

internal class NanoflowWidgetUninstallHttpTimeout : Exception("widget uninstall HTTP timed out")
internal class NanoflowWidgetUninstallHttpBusy : Exception("widget uninstall HTTP executor is busy")
internal class NanoflowWidgetUninstallHttpCancelled : Exception("widget uninstall HTTP cancelled")

/**
 * Owns cancellation state and the connection publication race. Cancellation is checked before
 * opening and again immediately before writing; a late connection is disconnected asynchronously.
 */
internal class NanoflowWidgetUninstallHttpState(
  private val disconnectExecutor: ExecutorService = sharedUninstallHttpCleanupExecutor,
  private val disconnect: (HttpURLConnection) -> Unit = { connection ->
    runCatching { connection.disconnect() }
  },
) {
  private val cancelled = AtomicBoolean(false)
  private val connectionRef = AtomicReference<HttpURLConnection?>()

  fun isCancelled(): Boolean = cancelled.get()

  fun cancel() {
    cancelled.set(true)
  }

  fun publish(connection: HttpURLConnection): Boolean {
    connectionRef.set(connection)
    return !cancelled.get()
  }

  /** Clears the normal path without scheduling cleanup; the HTTP task disconnects in its finally. */
  fun release(connection: HttpURLConnection): Boolean = connectionRef.compareAndSet(connection, null)

  /** Best-effort cancellation cleanup. The task's later finally remains responsible for disconnect. */
  fun disconnectForCancellation() {
    connectionRef.get()?.let(::disconnectAsync)
  }

  private fun disconnectAsync(connection: HttpURLConnection) {
    try {
      disconnectExecutor.execute { disconnect(connection) }
    } catch (_: RejectedExecutionException) {
      // The bounded cleanup lane is already occupied. Never block the Worker waiting to disconnect.
    }
  }
}

/** Runs the blocking HttpURLConnection call behind a finite wait so a socket cannot pin a Worker. */
internal class NanoflowWidgetUninstallHttpBoundary(
  private val executor: ExecutorService = sharedUninstallHttpExecutor,
  private val timeoutMs: Long = WIDGET_UNINSTALL_HTTP_BOUND_MS,
) {
  suspend fun <T> await(state: NanoflowWidgetUninstallHttpState, task: () -> T): T {
    val future: Future<T> = try {
      executor.submit(Callable { task() })
    } catch (error: RejectedExecutionException) {
      throw NanoflowWidgetUninstallHttpBusy()
    }

    try {
      return runInterruptible { future.get(timeoutMs, TimeUnit.MILLISECONDS) }
    } catch (error: TimeoutException) {
      cancel(future, state)
      throw NanoflowWidgetUninstallHttpTimeout()
    } catch (error: InterruptedException) {
      Thread.currentThread().interrupt()
      cancel(future, state)
      throw CancellationException("widget uninstall HTTP interrupted", error)
    } catch (error: CancellationException) {
      cancel(future, state)
      throw error
    } catch (error: ExecutionException) {
      throw error.cause ?: error
    }
  }

  private fun cancel(future: Future<*>, state: NanoflowWidgetUninstallHttpState) {
    state.cancel()
    future.cancel(true)
    state.disconnectForCancellation()
  }
}
