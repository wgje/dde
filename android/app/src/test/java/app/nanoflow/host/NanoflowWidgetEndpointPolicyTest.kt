package app.nanoflow.host

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertNull

class NanoflowWidgetEndpointPolicyTest {
  private val pinned = "https://fkhihclpghmmtbbywvoj.supabase.co"

  @Test
  fun `valid hosted supabase origin is normalized`() {
    assertEquals(
      pinned,
      NanoflowWidgetEndpointPolicy.normalizeHostedOrigin("https://fkhihclpghmmtbbywvoj.supabase.co/"),
    )
    assertEquals(
      pinned,
      NanoflowWidgetEndpointPolicy.normalizeHostedOrigin(" HTTPS://FKHIHCLPGHMMTBBYWVOJ.SUPABASE.CO "),
    )
  }

  @Test
  fun `placeholder endpoint is rejected`() {
    assertNull(NanoflowWidgetEndpointPolicy.normalizeHostedOrigin("https://your-project.supabase.co"))
  }

  @Test
  fun `non https endpoint is rejected`() {
    assertNull(NanoflowWidgetEndpointPolicy.normalizeHostedOrigin("http://fkhihclpghmmtbbywvoj.supabase.co"))
  }

  @Test
  fun `foreign or ambiguous hosts are rejected`() {
    assertNull(NanoflowWidgetEndpointPolicy.normalizeHostedOrigin("https://evil.example.com"))
    assertNull(NanoflowWidgetEndpointPolicy.normalizeHostedOrigin("https://supabase.co"))
    assertNull(NanoflowWidgetEndpointPolicy.normalizeHostedOrigin("https://nested.ref.supabase.co"))
  }

  @Test
  fun `userinfo path query fragment and explicit port are rejected`() {
    assertNull(
      NanoflowWidgetEndpointPolicy.normalizeHostedOrigin("https://user:pass@fkhihclpghmmtbbywvoj.supabase.co"),
    )
    assertNull(
      NanoflowWidgetEndpointPolicy.normalizeHostedOrigin("https://fkhihclpghmmtbbywvoj.supabase.co/functions/v1"),
    )
    assertNull(NanoflowWidgetEndpointPolicy.normalizeHostedOrigin("https://fkhihclpghmmtbbywvoj.supabase.co?x=1"))
    assertNull(NanoflowWidgetEndpointPolicy.normalizeHostedOrigin("https://fkhihclpghmmtbbywvoj.supabase.co#frag"))
    assertNull(NanoflowWidgetEndpointPolicy.normalizeHostedOrigin("https://fkhihclpghmmtbbywvoj.supabase.co:443"))
  }

  @Test
  fun `malformed or blank endpoints are rejected`() {
    assertNull(NanoflowWidgetEndpointPolicy.normalizeHostedOrigin(null))
    assertNull(NanoflowWidgetEndpointPolicy.normalizeHostedOrigin("  "))
    assertNull(NanoflowWidgetEndpointPolicy.normalizeHostedOrigin("not a url"))
    assertNull(NanoflowWidgetEndpointPolicy.normalizeHostedOrigin("//fkhihclpghmmtbbywvoj.supabase.co"))
  }

  @Test
  fun `runtime endpoint equal to the pinned project is accepted`() {
    assertEquals(pinned, NanoflowWidgetEndpointPolicy.resolvePinnedOrigin(pinned, pinned))
  }

  @Test
  fun `runtime endpoint differing from the pinned project is rejected`() {
    assertNull(NanoflowWidgetEndpointPolicy.resolvePinnedOrigin("https://otheraccount.supabase.co", pinned))
  }

  @Test
  fun `invalid runtime endpoint never falls back to the pinned project`() {
    assertNull(NanoflowWidgetEndpointPolicy.resolvePinnedOrigin("https://evil.example.com", pinned))
    assertNull(NanoflowWidgetEndpointPolicy.resolvePinnedOrigin("http://fkhihclpghmmtbbywvoj.supabase.co", pinned))
  }

  @Test
  fun `absent runtime endpoint fails closed`() {
    assertNull(NanoflowWidgetEndpointPolicy.resolvePinnedOrigin(null, pinned))
    assertNull(NanoflowWidgetEndpointPolicy.resolvePinnedOrigin("  ", pinned))
  }

  @Test
  fun `absent runtime endpoint with placeholder pin fails closed`() {
    assertNull(NanoflowWidgetEndpointPolicy.resolvePinnedOrigin(null, "https://your-project.supabase.co"))
    assertNull(NanoflowWidgetEndpointPolicy.resolvePinnedOrigin(null, null))
  }
  @Test
  fun `valid runtime endpoint with an invalid pin fails closed`() {
    assertNull(NanoflowWidgetEndpointPolicy.resolvePinnedOrigin(pinned, "https://your-project.supabase.co"))
    assertNull(NanoflowWidgetEndpointPolicy.resolvePinnedOrigin(pinned, null))
    assertNull(NanoflowWidgetEndpointPolicy.resolvePinnedOrigin(pinned, "https://evil.example.com"))
  }

  @Test
  fun `bootstrap endpoint with an invalid pin fails closed`() {
    assertNull(NanoflowWidgetEndpointPolicy.validateBootstrapOrigin(pinned, "https://your-project.supabase.co"))
    assertNull(NanoflowWidgetEndpointPolicy.validateBootstrapOrigin(pinned, null))
  }

  @Test
  fun `stored credential origin must be present and equal the pin`() {
    assertEquals(pinned, NanoflowWidgetEndpointPolicy.resolvePinnedOrigin(pinned, pinned))
    assertNull(NanoflowWidgetEndpointPolicy.resolvePinnedOrigin(null, pinned))
    assertNull(NanoflowWidgetEndpointPolicy.resolvePinnedOrigin("https://otheraccount.supabase.co", pinned))
    assertNull(NanoflowWidgetEndpointPolicy.resolvePinnedOrigin(pinned, "https://your-project.supabase.co"))
  }

  @Test
  fun `bootstrap endpoint must be hosted and match the pinned project`() {
    assertEquals(pinned, NanoflowWidgetEndpointPolicy.validateBootstrapOrigin(pinned, pinned))
    assertNull(NanoflowWidgetEndpointPolicy.validateBootstrapOrigin("https://otheraccount.supabase.co", pinned))
    assertNull(NanoflowWidgetEndpointPolicy.validateBootstrapOrigin("https://your-project.supabase.co", pinned))
    assertNull(NanoflowWidgetEndpointPolicy.validateBootstrapOrigin("https://evil.example.com", pinned))
    assertNull(NanoflowWidgetEndpointPolicy.validateBootstrapOrigin(null, pinned))
  }

  @Test
  fun `request origin requires a stored origin equal to the pin`() {
    assertEquals(pinned, NanoflowWidgetEndpointPolicy.requireRequestOrigin(pinned))
    assertFailsWith<IllegalArgumentException> { NanoflowWidgetEndpointPolicy.requireRequestOrigin(null) }
    assertFailsWith<IllegalArgumentException> {
      NanoflowWidgetEndpointPolicy.requireRequestOrigin("https://otheraccount.supabase.co")
    }
  }

  @Test
  fun `rejected endpoint carrying a secret returns no echoed value`() {
    assertNull(
      NanoflowWidgetEndpointPolicy.normalizeHostedOrigin(
        "https://fkhihclpghmmtbbywvoj.supabase.co/?widgetToken=super-secret-token",
      ),
    )
  }
}