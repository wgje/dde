package app.nanoflow.host

import android.net.Network
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.SynchronousQueue
import java.util.concurrent.ThreadPoolExecutor
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class NanoflowWidgetUninstallTransportExecutionTest {
  @Test
  fun `uninstall request sends activation id only when captured`() {
    val activation = "00000000-0000-4000-8000-000000000338"
    val activated = Json.parseToJsonElement(
      buildWidgetUninstallRequestBody(intent(activation), credential()),
    ).jsonObject
    assertEquals(activation, activated["activationId"]?.jsonPrimitive?.content)

    val legacy = Json.parseToJsonElement(
      buildWidgetUninstallRequestBody(intent(), credential()),
    ).jsonObject
    assertNull(legacy["activationId"])
  }

  @Test
  fun `validated-network preflight returns retryable without submitting HTTP`() = runBlocking {
    val executor = Executors.newSingleThreadExecutor()
    try {
      val transport = NanoflowWidgetUninstallHttpTransport(
        context = RuntimeEnvironment.getApplication(),
        networkAvailable = { false },
        boundary = NanoflowWidgetUninstallHttpBoundary(executor, timeoutMs = 50),
      )
      assertEquals(
        NanoflowWidgetUninstallRemoteResult.Retryable("NETWORK_UNAVAILABLE"),
        transport.execute(intent(), credential()),
      )
    } finally {
      executor.shutdownNow()
    }
  }

  @Test
  fun `default network snapshot requires stable identity and validation`() {
    val expected = NanoflowWidgetUninstallNetworkSnapshot(
      network = testNetwork(11),
      hasInternet = true,
      isValidated = true,
      isVpn = false,
    )

    assertTrue(
      isSnapshotIdentityCurrent(
        expected,
        expected.copy(network = testNetwork(11)),
      ),
    )
    assertFalse(
      isSnapshotIdentityCurrent(
        expected,
        expected.copy(network = testNetwork(12)),
      ),
    )
    assertFalse(
      isSnapshotIdentityCurrent(
        expected,
        expected.copy(isValidated = false),
      ),
    )
  }

  @Test
  fun `VPN underlying readiness is conservative and API31 gated`() {
    assertEquals(
      NanoflowWidgetUninstallVpnUnderlying.UNKNOWN,
      classifyVpnUnderlyingReadiness(30, 2, 1, true, false),
    )
    assertEquals(
      NanoflowWidgetUninstallVpnUnderlying.UNKNOWN,
      classifyVpnUnderlyingReadiness(31, 0, 0, false, false),
    )
    assertEquals(
      NanoflowWidgetUninstallVpnUnderlying.KNOWN_NO_PHYSICAL,
      classifyVpnUnderlyingReadiness(31, 1, 0, false, false),
    )
    assertEquals(
      NanoflowWidgetUninstallVpnUnderlying.VALIDATED_PHYSICAL,
      classifyVpnUnderlyingReadiness(31, 2, 1, true, false),
    )
    assertEquals(
      NanoflowWidgetUninstallVpnUnderlying.UNKNOWN,
      classifyVpnUnderlyingReadiness(31, 2, 1, false, false),
    )
    assertEquals(
      NanoflowWidgetUninstallVpnUnderlying.UNKNOWN,
      classifyVpnUnderlyingReadiness(31, 2, 1, false, true),
    )

    val knownNoPhysical = NanoflowWidgetUninstallNetworkSnapshot(
      network = testNetwork(11),
      hasInternet = true,
      isValidated = true,
      isVpn = true,
      vpnUnderlying = NanoflowWidgetUninstallVpnUnderlying.KNOWN_NO_PHYSICAL,
    )
    val validVpn = knownNoPhysical.copy(vpnUnderlying = NanoflowWidgetUninstallVpnUnderlying.VALIDATED_PHYSICAL)
    val unknownVpn = knownNoPhysical.copy(vpnUnderlying = NanoflowWidgetUninstallVpnUnderlying.UNKNOWN)
    assertFalse(knownNoPhysical.isReady())
    assertTrue(validVpn.isReady())
    assertTrue(unknownVpn.isReady(), "ambiguous VPN visibility must preserve the path")
  }

  @Test
  fun `snapshot mismatch returns network unavailable before HTTP`() = runBlocking {
    val transport = NanoflowWidgetUninstallHttpTransport(
      context = RuntimeEnvironment.getApplication(),
      networkAvailable = { true },
      expectedNetwork = NanoflowWidgetUninstallNetworkSnapshot(
        network = testNetwork(11),
        hasInternet = true,
        isValidated = true,
        isVpn = false,
      ),
    )

    assertEquals(
      NanoflowWidgetUninstallRemoteResult.Retryable("NETWORK_UNAVAILABLE"),
      transport.execute(intent(), credential()),
    )
  }

  @Test
  fun `blocking HTTP boundary times out without waiting for the task`() = runBlocking {
    val executor = Executors.newSingleThreadExecutor()
    val started = CountDownLatch(1)
    try {
      val boundary = NanoflowWidgetUninstallHttpBoundary(executor, timeoutMs = 50)
      val result = runCatching {
        boundary.await(NanoflowWidgetUninstallHttpState()) {
          started.countDown()
          CountDownLatch(1).await(30, TimeUnit.SECONDS)
          "late"
        }
      }
      assertTrue(started.await(1, TimeUnit.SECONDS))
      assertTrue(result.exceptionOrNull() is NanoflowWidgetUninstallHttpTimeout)
    } finally {
      executor.shutdownNow()
    }
  }

  @Test
  fun `saturated bounded executor returns busy without queuing stale work`() = runBlocking {
    val executor = ThreadPoolExecutor(
      1,
      1,
      0L,
      TimeUnit.MILLISECONDS,
      SynchronousQueue(),
      Executors.defaultThreadFactory(),
    )
    val started = CountDownLatch(1)
    val release = CountDownLatch(1)
    try {
      val boundary = NanoflowWidgetUninstallHttpBoundary(executor, timeoutMs = 5_000)
      val first = launch(Dispatchers.Default) {
        boundary.await(NanoflowWidgetUninstallHttpState()) {
          started.countDown()
          release.await(5, TimeUnit.SECONDS)
          "first"
        }
      }
      assertTrue(started.await(1, TimeUnit.SECONDS))
      val second = runCatching {
        boundary.await(NanoflowWidgetUninstallHttpState()) { "second" }
      }
      assertTrue(second.exceptionOrNull() is NanoflowWidgetUninstallHttpBusy)
      release.countDown()
      first.join()
    } finally {
      release.countDown()
      executor.shutdownNow()
    }
  }

  @Test
  fun `cancelled state rejects a late connection and disconnects off the caller`() {
    val cleanup = Executors.newSingleThreadExecutor()
    val entered = CountDownLatch(1)
    val release = CountDownLatch(1)
    val disconnected = CountDownLatch(1)
    try {
      val state = NanoflowWidgetUninstallHttpState(cleanup) {
        entered.countDown()
        release.await(10, TimeUnit.SECONDS)
        disconnected.countDown()
      }
      val connection = URL("https://example.invalid").openConnection() as HttpURLConnection
      state.cancel()
      assertFalse(state.publish(connection))
      val start = System.nanoTime()
      state.disconnectForCancellation()
      val elapsedMs = TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - start)
      assertTrue(elapsedMs < 500, "late disconnect must not block the Worker")
      assertTrue(entered.await(1, TimeUnit.SECONDS))
      release.countDown()
      assertTrue(disconnected.await(1, TimeUnit.SECONDS))
    } finally {
      cleanup.shutdownNow()
    }
  }

  private fun intent(activationId: String? = null) = NanoflowWidgetUninstallIntent(
    operationId = "e434f02d-0000-0000-0000-000000000338",
    appWidgetId = 338,
    instanceId = "instance-338",
    activationId = activationId,
    hostInstanceId = "338",
    sizeBucket = "4x2",
    deviceId = "device",
    installationId = "installation",
    bindingGeneration = 7,
    apiOrigin = "https://example.supabase.co",
    createdAtMs = 1_800_000_000_000L,
  )

  private fun credential() = NanoflowWidgetUninstallCredential(
    widgetToken = "token",
    deviceSecret = "secret",
    apiOrigin = "https://example.supabase.co",
  )

  private fun testNetwork(id: Int): Network =
    Network::class.java.getDeclaredConstructor(Int::class.javaPrimitiveType).apply {
      isAccessible = true
    }.newInstance(id)
}
