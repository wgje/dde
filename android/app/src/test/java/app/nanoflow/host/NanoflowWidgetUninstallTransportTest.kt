package app.nanoflow.host

import java.nio.file.Files
import java.nio.file.Path
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlin.test.assertTrue

class NanoflowWidgetUninstallTransportTest {
  private val pin = requireNotNull(
    NanoflowWidgetEndpointPolicy.normalizeHostedOrigin(BuildConfig.NANOFLOW_SUPABASE_URL),
  ) { "Android widget unit tests require -Pnanoflow.supabaseUrl=<real hosted project>" }

  @Test
  fun `only the pinned https origin without credentials query or path is accepted`() {
    assertEquals(pin, normalizeUninstallOrigin("$pin/"))
    assertEquals(pin, normalizeUninstallOrigin(pin.uppercase()))
    assertNull(normalizeUninstallOrigin("https://otheraccount.supabase.co"))
    assertNull(normalizeUninstallOrigin("http://${pin.removePrefix("https://")}"))
    assertNull(normalizeUninstallOrigin("https://user:pass@${pin.removePrefix("https://")}"))
    assertNull(normalizeUninstallOrigin("$pin/functions/v1"))
    assertNull(normalizeUninstallOrigin("$pin?x=1"))
    assertNull(normalizeUninstallOrigin("  "))
    assertNull(normalizeUninstallOrigin(null))
  }

  @Test
  fun `explicit acknowledgements are terminal success`() {
    assertEquals(
      NanoflowWidgetUninstallRemoteResult.Uninstalled,
      classifyUninstallResponse(200, """{"ok":true,"uninstalled":true,"alreadyUninstalled":false}"""),
    )
    assertEquals(
      NanoflowWidgetUninstallRemoteResult.AlreadyUninstalled,
      classifyUninstallResponse(200, """{"ok":true,"uninstalled":false,"alreadyUninstalled":true}"""),
    )
  }

  @Test
  fun `transport rate limit and server failures stay retryable`() {
    assertEquals(
      NanoflowWidgetUninstallRemoteResult.Retryable("RATE_LIMITED", 429),
      classifyUninstallResponse(429, """{"ok":false,"code":"RATE_LIMITED"}"""),
    )
    assertEquals(
      NanoflowWidgetUninstallRemoteResult.Retryable("RATE_LIMIT_UNAVAILABLE", 503),
      classifyUninstallResponse(503, """{"ok":false,"code":"RATE_LIMIT_UNAVAILABLE"}"""),
    )
    assertEquals(
      NanoflowWidgetUninstallRemoteResult.Retryable("RETRYABLE_HTTP_500", 500),
      classifyUninstallResponse(500, "not-json"),
    )
  }

  @Test
  fun `scope generation and instance conflicts are terminal and inspectable`() {
    assertEquals(
      NanoflowWidgetUninstallRemoteResult.Terminal("BINDING_GENERATION_MISMATCH", 409),
      classifyUninstallResponse(409, """{"ok":false,"code":"BINDING_GENERATION_MISMATCH"}"""),
    )
    assertEquals(
      NanoflowWidgetUninstallRemoteResult.Terminal("INSTANCE_UNINSTALL_CONFLICT", 409),
      classifyUninstallResponse(409, """{"ok":false,"code":"INSTANCE_UNINSTALL_CONFLICT"}"""),
    )
    assertEquals(
      NanoflowWidgetUninstallRemoteResult.Terminal("WIDGET_ACTIVATION_MISMATCH", 409),
      classifyUninstallResponse(409, """{"ok":false,"code":"WIDGET_ACTIVATION_MISMATCH"}"""),
    )
    assertEquals(
      NanoflowWidgetUninstallRemoteResult.Terminal("INSTANCE_NOT_FOUND", 404),
      classifyUninstallResponse(404, """{"ok":false,"code":"INSTANCE_NOT_FOUND"}"""),
    )
    assertEquals(
      NanoflowWidgetUninstallRemoteResult.Terminal("DEVICE_REVOKED", 401),
      classifyUninstallResponse(401, """{"ok":false,"code":"DEVICE_REVOKED"}"""),
    )
  }

  @Test
  fun `transport has validated-network preflight and bounded blocking bridge`() {
    val source = listOf(
      "src/main/java/app/nanoflow/host/NanoflowWidgetUninstallTransport.kt",
      "app/src/main/java/app/nanoflow/host/NanoflowWidgetUninstallTransport.kt",
      "android/app/src/main/java/app/nanoflow/host/NanoflowWidgetUninstallTransport.kt",
      "src/main/java/app/nanoflow/host/NanoflowWidgetUninstallNetwork.kt",
      "app/src/main/java/app/nanoflow/host/NanoflowWidgetUninstallNetwork.kt",
      "android/app/src/main/java/app/nanoflow/host/NanoflowWidgetUninstallNetwork.kt",
    ).map(Path::of).filter(Files::exists).joinToString("\n") { it.toFile().readText() }

    assertTrue(source.contains("NETWORK_UNAVAILABLE"))
    assertTrue(source.contains("NET_CAPABILITY_VALIDATED"))
    assertTrue(source.contains("ThreadPoolExecutor"))
    assertTrue(source.contains("SynchronousQueue"))
    assertTrue(source.contains("future.get("))
    assertTrue(source.contains("instanceFollowRedirects = false"))
  }

  @Test
  fun `redirect responses are terminal and never followed`() {
    assertEquals(
      NanoflowWidgetUninstallRemoteResult.Terminal("UNTRUSTED_REDIRECT", 307),
      classifyUninstallResponse(307, ""),
    )
  }

  @Test
  fun `a 2xx without explicit acknowledgement is never treated as success`() {
    assertEquals(
      NanoflowWidgetUninstallRemoteResult.Terminal("INVALID_SUCCESS_RESPONSE", 200),
      classifyUninstallResponse(200, """{"ok":true}"""),
    )
    assertEquals(
      NanoflowWidgetUninstallRemoteResult.Terminal("INSTANCE_UNINSTALL_FAILED", 200),
      classifyUninstallResponse(200, """{"ok":false,"code":"INSTANCE_UNINSTALL_FAILED"}"""),
    )
  }
}
