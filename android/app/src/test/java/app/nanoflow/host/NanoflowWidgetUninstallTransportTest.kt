package app.nanoflow.host

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull

class NanoflowWidgetUninstallTransportTest {
  @Test
  fun `only https origins without credentials query or path are accepted`() {
    assertEquals("https://example.supabase.co", normalizeUninstallOrigin("https://example.supabase.co/"))
    assertNull(normalizeUninstallOrigin("http://example.supabase.co"))
    assertNull(normalizeUninstallOrigin("https://user:pass@example.supabase.co"))
    assertNull(normalizeUninstallOrigin("https://example.supabase.co/functions/v1"))
    assertNull(normalizeUninstallOrigin("https://example.supabase.co?x=1"))
    assertNull(normalizeUninstallOrigin("  "))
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
      NanoflowWidgetUninstallRemoteResult.Terminal("INSTANCE_NOT_FOUND", 404),
      classifyUninstallResponse(404, """{"ok":false,"code":"INSTANCE_NOT_FOUND"}"""),
    )
    assertEquals(
      NanoflowWidgetUninstallRemoteResult.Terminal("DEVICE_REVOKED", 401),
      classifyUninstallResponse(401, """{"ok":false,"code":"DEVICE_REVOKED"}"""),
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
