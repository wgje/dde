package app.nanoflow.host

import android.content.Context
import androidx.datastore.preferences.core.edit
import androidx.datastore.preferences.core.stringPreferencesKey
import androidx.test.core.app.ApplicationProvider
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.sync.Mutex
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import kotlin.test.*

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class NanoflowWidgetOwnerRecoveryTest {
  private val context = ApplicationProvider.getApplicationContext<Context>()
  private val securePreferences = context.getSharedPreferences(
    "nanoflow-widget-owner-recovery-test",
    Context.MODE_PRIVATE,
  )
  private val store = NanoflowWidgetStore(context, securePreferences)
  private val binding = NanoflowWidgetOwnerBinding(context, Mutex())
  private val identity = WidgetDeviceIdentity(
    installationId = "11111111-1111-4111-8111-111111111111",
    deviceId = "22222222-2222-4222-8222-222222222222",
    deviceSecret = "synthetic-device-secret",
  )

  private suspend fun seedCorruptOwner(corrupt: String) {
    context.widgetDataStore.edit { prefs ->
      prefs[ownerIdentityKey(7)] = corrupt
      prefs[instanceIdKey(7)] = "33333333-3333-4333-8333-333333333333"
    }
  }


  private fun NanoflowWidgetOwnerPreparation.requireReady(): NanoflowWidgetOwnerIdentityState =
    (this as NanoflowWidgetOwnerPreparation.Ready).state

  private suspend fun resetWidgetState() {
    store.clearAllWidgetState(clearPendingPushToken = true) { false }
    securePreferences.edit().clear().commit()
    context.widgetDataStore.edit { it.clear() }
  }

  private suspend fun seedActiveBindingWithSummary(appWidgetId: Int): WidgetDeviceIdentity {
    val deviceIdentity = store.ensureDeviceIdentity()
    val ownerUserId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
    val scope = NanoflowWidgetOwnerScope(
      deviceIdentity.installationId,
      deviceIdentity.deviceId,
      appWidgetId.toString(),
    )
    store.ensureInstanceId(appWidgetId)
    val contextState = store.ownerBinding.prepare(appWidgetId, deviceIdentity, null).requireReady()
    val contextNonce = assertNotNull(contextState.pending).nonce
    assertTrue(store.ownerBinding.select(
      WidgetOwnerContextPayload(
        installationId = deviceIdentity.installationId,
        deviceId = deviceIdentity.deviceId,
        hostInstanceId = appWidgetId.toString(),
        bootstrapNonce = contextNonce,
        ownerUserId = ownerUserId,
        instanceId = null,
      ),
      scope,
    ))
    val registerState = store.ownerBinding.prepare(appWidgetId, deviceIdentity, null).requireReady()
    val registerPending = assertNotNull(registerState.pending)
    store.finalizeBootstrapPayload(
      WidgetBootstrapPayload(
        widgetToken = "synthetic-widget-token",
        installationId = deviceIdentity.installationId,
        deviceId = deviceIdentity.deviceId,
        supabaseUrl = testWidgetSupabaseUrl(),
        bindingGeneration = 3,
        expiresAt = "2099-01-01T00:00:00Z",
        bootstrapNonce = registerPending.nonce,
        instanceId = registerPending.instanceId,
        hostInstanceId = appWidgetId.toString(),
        bootstrapPhase = NanoflowBootstrapContract.PHASE_REGISTER,
        ownerUserId = ownerUserId,
      ),
      acceptedPushToken = null,
    )
    val start = store.beginAuthoritativeRefresh(appWidgetId)
    assertNotNull(store.commitAuthoritativeRefresh(
      start.ticket,
      NanoflowWidgetAuthoritativeRefreshCommit(
        summary = WidgetSummaryResponse(
          trustState = "trusted",
          sourceState = "cloud-confirmed",
          entryUrl = "./#/projects",
        ),
      ),
    ))
    return deviceIdentity
  }

  @Test fun `corrupt owner identity becomes typed recovery and preserves raw evidence`() = runBlocking {
    context.widgetDataStore.edit { it.clear() }
    try {
      val corrupt = "{\"version\":1,\"broken\":true}"
      seedCorruptOwner(corrupt)

      val preparation = binding.prepare(7, identity, null)

      assertTrue(preparation is NanoflowWidgetOwnerPreparation.RecoveryRequired)
      val evidence = (preparation as NanoflowWidgetOwnerPreparation.RecoveryRequired).evidence
      assertEquals(corrupt, evidence.raw)
      assertEquals(64, evidence.sha256.length)
      assertEquals(corrupt, context.widgetDataStore.data.first()[ownerIdentityKey(7)])
      assertEquals(evidence.sha256, binding.recoveryEvidence(7)?.sha256)
      assertTrue(binding.recoveryRequired(7, identity))
    } finally {
      context.widgetDataStore.edit { it.clear() }
    }
  }

  @Test fun `explicit rebind archives evidence and starts a fresh owner context`() = runBlocking {
    context.widgetDataStore.edit { it.clear() }
    try {
      val corrupt = "{\"version\":1,\"unknown\":\"legacy\"}"
      seedCorruptOwner(corrupt)

      val state = binding.beginRecoveryRebind(7, identity, null)

      assertEquals(NanoflowWidgetOwnerStage.OWNER_CONTEXT_PENDING, state.pending?.stage)
      assertNull(state.activeOwnerUserId)
      assertEquals(corrupt, binding.recoveryEvidence(7)?.raw)
      assertTrue(binding.recoveryRequired(7, identity))
      assertTrue(binding.prepare(7, identity, null) is NanoflowWidgetOwnerPreparation.Ready)
      val nonce = assertNotNull(state.pending?.nonce)
      assertEquals(nonce, context.widgetDataStore.data.first()[stringPreferencesKey(pendingBootstrapNonceKey(7))])
    } finally {
      context.widgetDataStore.edit { it.clear() }
    }
  }

  @Test fun `rebind refuses an identity that is still valid`(): Unit = runBlocking {
    context.widgetDataStore.edit { it.clear() }
    try {
      assertTrue(binding.prepare(7, identity, null) is NanoflowWidgetOwnerPreparation.Ready)
      assertFailsWith<IllegalArgumentException> { binding.beginRecoveryRebind(7, identity, null) }
      Unit
    } finally {
      context.widgetDataStore.edit { it.clear() }
    }
  }


  @Test fun `empty corrupt owner identity is archived and can be explicitly rebound`() = runBlocking {
    resetWidgetState()
    try {
      seedCorruptOwner("")

      val preparation = binding.prepare(7, identity, null, nowMs = 1_000L)

      val evidence = (preparation as NanoflowWidgetOwnerPreparation.RecoveryRequired).evidence
      assertEquals("", evidence.raw)
      assertEquals(evidence.sha256, binding.recoveryEvidence(7)?.sha256)

      val state = binding.beginRecoveryRebind(7, identity, null, nowMs = 2_000L)

      assertEquals(NanoflowWidgetOwnerStage.OWNER_CONTEXT_PENDING, state.pending?.stage)
      assertEquals("", binding.recoveryEvidence(7)?.raw)
      assertTrue(binding.recoveryRequired(7, identity))
    } finally {
      resetWidgetState()
    }
  }

  @Test fun `explicit rebind preserves first observed recovery evidence metadata`() = runBlocking {
    resetWidgetState()
    try {
      seedCorruptOwner("{\"version\":1,\"unknown\":\"legacy\"}")
      val first = binding.prepare(7, identity, null, nowMs = 1_000L)
        as NanoflowWidgetOwnerPreparation.RecoveryRequired

      binding.beginRecoveryRebind(7, identity, null, nowMs = 2_000L)

      val persisted = assertNotNull(binding.recoveryEvidence(7))
      assertEquals(first.evidence.raw, persisted.raw)
      assertEquals(first.evidence.sha256, persisted.sha256)
      assertEquals(1_000L, persisted.recordedAtMs)
      assertEquals("owner-identity-decode", persisted.reason)
    } finally {
      resetWidgetState()
    }
  }

  @Test fun `corrupt owner identity is still recovered when an active binding and summary exist`(): Unit = runBlocking {
    resetWidgetState()
    try {
      val deviceIdentity = seedActiveBindingWithSummary(7)
      context.widgetDataStore.edit { prefs ->
        prefs[ownerIdentityKey(7)] = "{corrupt-after-bind"
      }

      val repository = NanoflowWidgetRepository(context, store)
      assertFailsWith<NanoflowWidgetOwnerRecoveryRequiredException> {
        repository.buildLaunchUri(
          appWidgetId = 7,
          preferredEntrySource = NanoFlowEntrySource.WIDGET,
          launchIntent = NanoFlowLaunchIntent.OPEN_WORKSPACE,
        )
      }

      val recoveryModel = repository.buildRenderModel(7)
      assertEquals(context.getString(R.string.nanoflow_widget_recovery_title), recoveryModel.title)
      assertTrue(recoveryModel.showSetup)
      assertEquals("WIDGET_BOOTSTRAP_REQUIRED", repository.refreshSummary(7).code)
      assertEquals(
        NanoflowWidgetFocusReplayDisposition.REJECTED,
        repository.promoteFocusSecondaryTask(7, "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"),
      )
      assertEquals(
        NanoflowWidgetFocusReplayDisposition.REJECTED,
        repository.completeFrontFocusTask(7, "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"),
      )
      assertEquals(
        NanoflowWidgetFocusReplayDisposition.REJECTED,
        repository.suspendFrontFocusTask(7, "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", 5),
      )
      assertEquals(
        WidgetGateDelivery.REJECTED,
        repository.markBlackBoxEntry(
          appWidgetId = 7,
          entryId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
          action = BlackBoxEntryAction.READ,
          ownerDeviceId = deviceIdentity.deviceId,
          operationId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
          originBindingGeneration = 3,
        ),
      )
      assertNull(repository.shiftGatePage(
        NanoflowWidgetReplayEvent(
          eventId = "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
          operationId = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee",
          kind = "gate-navigation",
          appWidgetId = 7,
          delta = 1,
          ownerDeviceId = deviceIdentity.deviceId,
          bindingGeneration = 3,
          createdAtMs = 1_000L,
          updatedAtMs = 1_000L,
        ),
      ))
      Unit
    } finally {
      resetWidgetState()
    }
  }


  @Test fun `explicit rebind fences old binding and summary until a new binding commits`(): Unit = runBlocking {
    resetWidgetState()
    try {
      val deviceIdentity = seedActiveBindingWithSummary(7)
      context.widgetDataStore.edit { prefs ->
        prefs[ownerIdentityKey(7)] = "{corrupt-before-explicit-rebind"
      }
      val repository = NanoflowWidgetRepository(context, store)

      assertFailsWith<NanoflowWidgetOwnerRecoveryRequiredException> {
        repository.buildLaunchUri(
          appWidgetId = 7,
          preferredEntrySource = NanoFlowEntrySource.WIDGET,
          launchIntent = NanoFlowLaunchIntent.OPEN_WORKSPACE,
        )
      }
      val scope = NanoflowWidgetOwnerScope(
        deviceIdentity.installationId,
        deviceIdentity.deviceId,
        "7",
      )
      store.beginOwnerRecoveryRebind(7)
      assertTrue(store.ownerRecoveryRequired(7))
      assertNull(store.readSummary(7))
      assertTrue(repository.shouldBootstrap(7))
      assertEquals(
        context.getString(R.string.nanoflow_widget_recovery_title),
        repository.buildRenderModel(7).title,
      )
      assertEquals("WIDGET_BOOTSTRAP_REQUIRED", repository.refreshSummary(7).code)

      val rebound = assertIs<NanoflowWidgetOwnerPreparation.Ready>(
        store.ownerBinding.prepare(7, deviceIdentity, null),
      ).state
      val contextNonce = assertNotNull(rebound.pending).nonce
      val ownerUserId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
      assertTrue(store.ownerBinding.select(
        WidgetOwnerContextPayload(
          installationId = deviceIdentity.installationId,
          deviceId = deviceIdentity.deviceId,
          hostInstanceId = "7",
          bootstrapNonce = contextNonce,
          ownerUserId = ownerUserId,
          instanceId = null,
        ),
        scope,
      ))
      val register = assertIs<NanoflowWidgetOwnerPreparation.Ready>(
        store.ownerBinding.prepare(7, deviceIdentity, null),
      ).state
      val registerPending = assertNotNull(register.pending)
      store.finalizeBootstrapPayload(
        WidgetBootstrapPayload(
          widgetToken = "replacement-widget-token",
          installationId = deviceIdentity.installationId,
          deviceId = deviceIdentity.deviceId,
          supabaseUrl = testWidgetSupabaseUrl(),
          bindingGeneration = 4,
          expiresAt = "2099-01-01T00:00:00Z",
          bootstrapNonce = registerPending.nonce,
          instanceId = registerPending.instanceId,
          hostInstanceId = "7",
          bootstrapPhase = NanoflowBootstrapContract.PHASE_REGISTER,
          ownerUserId = ownerUserId,
        ),
        acceptedPushToken = null,
      )
      assertFalse(store.ownerRecoveryRequired(7))
      assertEquals(4, assertNotNull(store.readBinding()).bindingGeneration)
    } finally {
      resetWidgetState()
    }
  }

  @Test fun `owner instance conflict records typed recovery and requires explicit rebind`(): Unit = runBlocking {
    resetWidgetState()
    try {
      val scope = NanoflowWidgetOwnerScope(
        identity.installationId,
        identity.deviceId,
        "7",
      )
      val ownerUserId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
      val knownInstanceId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"
      val conflictingInstanceId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc"
      val initial = NanoflowWidgetOwnerIdentity.initial(scope, null)
      val firstAttempt = NanoflowWidgetOwnerIdentity.begin(
        initial,
        "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
        1_000L,
      )
      val selected = NanoflowWidgetOwnerIdentity.selectOwner(
        firstAttempt.state,
        "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
        ownerUserId,
        knownInstanceId,
        "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee",
        1_100L,
      )
      val committed = NanoflowWidgetOwnerIdentity.commit(
        selected.state,
        scope,
        "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee",
        ownerUserId,
        knownInstanceId,
        1_200L,
      )
      val contextAttempt = NanoflowWidgetOwnerIdentity.begin(
        committed.state,
        "ffffffff-ffff-4fff-8fff-ffffffffffff",
        1_300L,
      )
      val originalRaw = NanoflowWidgetOwnerIdentity.encode(contextAttempt.state)
      context.widgetDataStore.edit { prefs ->
        prefs[ownerIdentityKey(7)] = originalRaw
        prefs[stringPreferencesKey(pendingBootstrapNonceKey(7))] = "ffffffff-ffff-4fff-8fff-ffffffffffff"
      }

      assertFalse(binding.select(
        WidgetOwnerContextPayload(
          installationId = identity.installationId,
          deviceId = identity.deviceId,
          hostInstanceId = "7",
          bootstrapNonce = "ffffffff-ffff-4fff-8fff-ffffffffffff",
          ownerUserId = ownerUserId,
          instanceId = conflictingInstanceId,
        ),
        scope,
        nowMs = 1_400L,
      ))
      val evidence = assertNotNull(binding.recoveryEvidence(7))
      assertEquals("owner-instance-conflict", evidence.reason)
      assertEquals(originalRaw, evidence.raw)
      assertTrue(binding.recoveryRequired(7, identity))
      assertTrue(binding.prepare(7, identity, null, nowMs = 1_500L) is NanoflowWidgetOwnerPreparation.RecoveryRequired)

      val rebound = binding.beginRecoveryRebind(7, identity, null, nowMs = 1_600L)
      assertEquals(NanoflowWidgetOwnerStage.OWNER_CONTEXT_PENDING, rebound.pending?.stage)
      assertEquals("owner-instance-conflict", binding.recoveryEvidence(7)?.reason)
      assertTrue(binding.recoveryRequired(7, identity))
      assertTrue(binding.prepare(7, identity, null, nowMs = 1_700L) is NanoflowWidgetOwnerPreparation.Ready)
    } finally {
      resetWidgetState()
    }
  }

  @Test fun `owner recovery remains isolated to the affected widget sibling`(): Unit = runBlocking {
    resetWidgetState()
    try {
      seedActiveBindingWithSummary(7)
      seedActiveBindingWithSummary(8)
      val siblingRaw = assertNotNull(
        context.widgetDataStore.data.first()[ownerIdentityKey(8)],
      )
      context.widgetDataStore.edit { prefs ->
        prefs[ownerIdentityKey(7)] = "{corrupt-sibling-owner"
      }

      assertTrue(store.ownerRecoveryRequired(7))
      assertFalse(store.ownerRecoveryRequired(8))
      val repository = NanoflowWidgetRepository(context, store)
      assertTrue(repository.shouldBootstrap(7))
      assertFalse(repository.shouldBootstrap(8))
      assertNotEquals(
        context.getString(R.string.nanoflow_widget_recovery_title),
        repository.buildRenderModel(8).title,
      )

      store.beginOwnerRecoveryRebind(7)

      assertTrue(store.ownerRecoveryRequired(7))
      assertFalse(store.ownerRecoveryRequired(8))
      assertEquals(siblingRaw, context.widgetDataStore.data.first()[ownerIdentityKey(8)])
      assertNotNull(store.readSummary(8))
      assertEquals(
        context.getString(R.string.nanoflow_widget_recovery_title),
        repository.buildRenderModel(7).title,
      )
      assertNotEquals(
        context.getString(R.string.nanoflow_widget_recovery_title),
        repository.buildRenderModel(8).title,
      )
    } finally {
      resetWidgetState()
    }
  }
}
