package app.nanoflow.host

import android.net.Uri
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class NanoflowWidgetOwnerContractTest {
  private val installation = "00000000-0000-4000-8000-000000000001"
  private val device = "00000000-0000-4000-8000-000000000002"
  private val nonce = "00000000-0000-4000-8000-000000000003"
  private val owner = "00000000-0000-4000-8000-000000000010"
  private val instance = "00000000-0000-4000-8000-000000000020"

  private fun callback(vararg params: Pair<String, String>): Uri {
    val query = params.joinToString("&") { (key, value) -> "$key=${Uri.encode(value)}" }
    return Uri.parse("nanoflow-widget://bootstrap?$query")
  }

  private fun registerCallback(phase: String?, ownerUserId: String?, activationId: String? = null): Uri {
    val params = mutableListOf(
      NanoflowBootstrapContract.PARAM_WIDGET_TOKEN to "token",
      NanoflowBootstrapContract.PARAM_INSTALLATION_ID to installation,
      NanoflowBootstrapContract.PARAM_DEVICE_ID to device,
      NanoflowBootstrapContract.PARAM_BINDING_GENERATION to "3",
      NanoflowBootstrapContract.PARAM_EXPIRES_AT to "2026-12-13T00:00:00Z",
      NanoflowBootstrapContract.PARAM_BOOTSTRAP_NONCE to nonce,
      NanoflowBootstrapContract.PARAM_INSTANCE_ID to instance,
      NanoflowBootstrapContract.PARAM_HOST_INSTANCE_ID to "42",
    )
    if (phase != null) params += NanoflowBootstrapContract.PARAM_BOOTSTRAP_PHASE to phase
    if (ownerUserId != null) params += NanoflowBootstrapContract.PARAM_OWNER_USER_ID to ownerUserId
    if (activationId != null) params += NanoflowBootstrapContract.PARAM_WIDGET_ACTIVATION_ID to activationId
    return callback(*params.toTypedArray())
  }

  @Test fun `launch carries phase without changing legacy parameters`() {
    val context = WidgetBridgeContext(
      installationId = installation,
      deviceId = device,
      deviceSecret = "secret",
      clientVersion = "1",
      instanceId = instance,
      hostInstanceId = "42",
      bootstrapNonce = nonce,
      sizeBucket = "medium",
      pendingPushToken = null,
      bootstrapPhase = NanoflowBootstrapContract.PHASE_OWNER_CONTEXT,
      bootstrapTicket = "v1." + "A".repeat(16) + "." + "B".repeat(22),
      bootstrapTicketId = "00000000-0000-4000-8000-000000000099",
    )
    val fragment = NanoflowBootstrapContract.buildLaunchUri(
      NanoFlowEntrySource.TWA,
      NanoFlowLaunchIntent.OPEN_WORKSPACE,
      context,
    ).encodedFragment
    assertNotNull(fragment)
    assertTrue(fragment.contains("widgetBootstrapPhase=owner-context"))
    assertTrue(fragment.contains("widgetInstanceId=$instance"))
    assertTrue(fragment.contains("widgetBootstrapNonce=$nonce"))
    assertTrue(fragment.contains("widgetBootstrapTicketId=00000000-0000-4000-8000-000000000099"))
    assertFalse(fragment.contains("widgetUninstallFence"))
    assertFalse(fragment.contains("widgetDeviceSecret"))
  }

  @Test fun `register callback keeps phase and canonical owner`() {
    val payload = assertNotNull(
      NanoflowBootstrapContract.parseBootstrapPayload(
        registerCallback(NanoflowBootstrapContract.PHASE_REGISTER, owner),
      ),
    )
    assertEquals(NanoflowBootstrapContract.PHASE_REGISTER, payload.bootstrapPhase)
    assertEquals(owner, payload.ownerUserId)
    assertEquals(instance, payload.instanceId)
    assertNull(payload.widgetActivationId)
  }

  @Test fun `register callback activation id must equal the bootstrap nonce`() {
    val payload = assertNotNull(
      NanoflowBootstrapContract.parseBootstrapPayload(
        registerCallback(NanoflowBootstrapContract.PHASE_REGISTER, owner, nonce),
      ),
    )
    assertEquals(nonce, payload.widgetActivationId)
    assertNull(NanoflowBootstrapContract.parseBootstrapPayload(
      registerCallback(NanoflowBootstrapContract.PHASE_REGISTER, owner, "00000000-0000-4000-8000-000000000004"),
    ))
    assertNull(NanoflowBootstrapContract.parseBootstrapPayload(
      registerCallback(NanoflowBootstrapContract.PHASE_REGISTER, owner, "not-a-uuid"),
    ))
  }

  @Test fun `legacy callback without phase stays valid and ownerless`() {
    val payload = assertNotNull(NanoflowBootstrapContract.parseBootstrapPayload(registerCallback(null, null)))
    assertNull(payload.bootstrapPhase)
    assertNull(payload.ownerUserId)
    assertNull(payload.widgetActivationId)
  }

  @Test fun `register phase requires a canonical owner and rejects owner-context payloads`() {
    assertNull(NanoflowBootstrapContract.parseBootstrapPayload(registerCallback(NanoflowBootstrapContract.PHASE_REGISTER, null)))
    assertNull(NanoflowBootstrapContract.parseBootstrapPayload(registerCallback(NanoflowBootstrapContract.PHASE_REGISTER, "not-a-uuid")))
    assertNull(
      NanoflowBootstrapContract.parseBootstrapPayload(
        registerCallback(NanoflowBootstrapContract.PHASE_OWNER_CONTEXT, owner),
      ),
    )
  }

  @Test fun `owner context callback is tokenless and strictly canonical`() {
    val parsed = assertNotNull(
      NanoflowBootstrapContract.parseOwnerContextPayload(
        callback(
          NanoflowBootstrapContract.PARAM_BOOTSTRAP_PHASE to NanoflowBootstrapContract.PHASE_OWNER_CONTEXT,
          NanoflowBootstrapContract.PARAM_INSTALLATION_ID to installation,
          NanoflowBootstrapContract.PARAM_DEVICE_ID to device,
          NanoflowBootstrapContract.PARAM_BOOTSTRAP_NONCE to nonce,
          NanoflowBootstrapContract.PARAM_OWNER_USER_ID to owner,
          NanoflowBootstrapContract.PARAM_HOST_INSTANCE_ID to "42",
        ),
      ),
    )
    assertEquals(owner, parsed.ownerUserId)
    assertEquals(nonce, parsed.bootstrapNonce)
    assertNull(parsed.instanceId)

    assertNull(
      NanoflowBootstrapContract.parseOwnerContextPayload(
        callback(
          NanoflowBootstrapContract.PARAM_BOOTSTRAP_PHASE to NanoflowBootstrapContract.PHASE_OWNER_CONTEXT,
          NanoflowBootstrapContract.PARAM_WIDGET_TOKEN to "token",
          NanoflowBootstrapContract.PARAM_INSTALLATION_ID to installation,
          NanoflowBootstrapContract.PARAM_DEVICE_ID to device,
          NanoflowBootstrapContract.PARAM_BOOTSTRAP_NONCE to nonce,
          NanoflowBootstrapContract.PARAM_OWNER_USER_ID to owner,
          NanoflowBootstrapContract.PARAM_HOST_INSTANCE_ID to "42",
        ),
      ),
    )
    assertNull(
      NanoflowBootstrapContract.parseOwnerContextPayload(
        callback(
          NanoflowBootstrapContract.PARAM_BOOTSTRAP_PHASE to NanoflowBootstrapContract.PHASE_OWNER_CONTEXT,
          NanoflowBootstrapContract.PARAM_INSTALLATION_ID to installation,
          NanoflowBootstrapContract.PARAM_DEVICE_ID to device,
          NanoflowBootstrapContract.PARAM_BOOTSTRAP_NONCE to "bad-nonce",
          NanoflowBootstrapContract.PARAM_OWNER_USER_ID to owner,
          NanoflowBootstrapContract.PARAM_HOST_INSTANCE_ID to "42",
        ),
      ),
    )
  }

  @Test fun `callback telemetry phase is fixed and never echoes query values`() {
    assertEquals(
      NanoflowBootstrapContract.PHASE_OWNER_CONTEXT,
      NanoflowBootstrapContract.callbackTelemetryPhase(
        callback(NanoflowBootstrapContract.PARAM_BOOTSTRAP_PHASE to NanoflowBootstrapContract.PHASE_OWNER_CONTEXT),
      ),
    )
    assertEquals(
      NanoflowBootstrapContract.PHASE_REGISTER,
      NanoflowBootstrapContract.callbackTelemetryPhase(
        callback(NanoflowBootstrapContract.PARAM_BOOTSTRAP_PHASE to NanoflowBootstrapContract.PHASE_REGISTER),
      ),
    )
    assertEquals(
      CALLBACK_TELEMETRY_PHASE_LEGACY,
      NanoflowBootstrapContract.callbackTelemetryPhase(registerCallback(null, null)),
    )
    assertEquals(
      CALLBACK_TELEMETRY_PHASE_UNKNOWN,
      NanoflowBootstrapContract.callbackTelemetryPhase(
        callback(NanoflowBootstrapContract.PARAM_BOOTSTRAP_PHASE to "sensitive-marker"),
      ),
    )
    assertEquals(
      CALLBACK_TELEMETRY_PHASE_UNKNOWN,
      NanoflowBootstrapContract.callbackTelemetryPhase(Uri.parse("https://example.invalid/?phase=owner-context")),
    )
  }

  @Test fun `bootstrap launch uses the web origin owner parameter and bypasses the shell worker`() {
    val context = WidgetBridgeContext(
      installationId = installation,
      deviceId = device,
      deviceSecret = "secret",
      clientVersion = "1",
      instanceId = instance,
      hostInstanceId = "42",
      bootstrapNonce = nonce,
      sizeBucket = "medium",
      pendingPushToken = null,
      bootstrapPhase = NanoflowBootstrapContract.PHASE_REGISTER,
      originOwnerUserId = owner,
      bootstrapTicket = "v1." + "A".repeat(16) + "." + "B".repeat(22),
      bootstrapTicketId = "00000000-0000-4000-8000-000000000099",
    )
    val launchUri = NanoflowBootstrapContract.buildLaunchUri(
      NanoFlowEntrySource.TWA,
      NanoFlowLaunchIntent.OPEN_WORKSPACE,
      context,
    )

    assertTrue("ngsw-bypass" in launchUri.queryParameterNames)
    val fragment = assertNotNull(launchUri.encodedFragment)
    assertTrue(fragment.contains("widgetOriginOwnerUserId=$owner"))
    assertTrue(fragment.contains("widgetUninstallFence=1"))
    assertFalse(fragment.contains("widgetOwnerUserId=$owner"))
    assertFalse(fragment.contains("ngsw-bypass"))
  }

  @Test fun `ordinary workspace launch does not bypass the service worker`() {
    val launchUri = NanoflowBootstrapContract.buildLaunchUri(
      NanoFlowEntrySource.TWA,
      NanoFlowLaunchIntent.OPEN_WORKSPACE,
      bridgeContext = null,
    )

    assertFalse("ngsw-bypass" in launchUri.queryParameterNames)
  }

}
