package app.nanoflow.host

import android.content.Context
import androidx.datastore.preferences.core.edit
import androidx.datastore.preferences.core.intPreferencesKey
import androidx.datastore.preferences.core.stringPreferencesKey
import androidx.test.core.app.ApplicationProvider
import java.util.UUID
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class NanoflowWidgetBootstrapFinalizationTest {
  private val context: Context = ApplicationProvider.getApplicationContext()
  private val securePreferences by lazy {
    context.getSharedPreferences("bootstrap-finalization-test", Context.MODE_PRIVATE)
  }

  @Before
  fun resetWidgetState() {
    runBlocking {
      context.widgetDataStore.edit { it.clear() }
      securePreferences.edit().clear().commit()
    }
  }

  private fun newStore() = NanoflowWidgetStore(context, securePreferences)

  @Test
  fun `finalization verifies instance and clears the exact pending nonce`() = runBlocking {
    val store = newStore()
    store.persistInstanceId(HOST_ID, "instance-a")
    val nonce = store.issueBootstrapNonce(HOST_ID, null)

    store.finalizeBootstrapPayload(payload("instance-a", nonce), acceptedPushToken = null)

    assertEquals("device-a", store.readBinding()?.deviceId)
    assertEquals("instance-a", store.readInstanceId(HOST_ID))
    assertNull(store.readPendingBootstrap(HOST_ID))
    val pending = NanoflowWidgetPendingBootstrapRefreshStore(context)
    val marker = pending.readAll().single()
    assertEquals(HOST_ID, marker.appWidgetId)
    assertEquals(7, marker.bindingGeneration)

    pending.clear(marker.copy(bindingGeneration = 6))
    assertEquals(1, pending.readAll().size)
    pending.clear(marker)
    assertTrue(pending.readAll().isEmpty())
  }

  @Test
  fun `committed bootstrap can show preparation before the first summary`() = runBlocking {
    val store = newStore()
    store.persistInstanceId(HOST_ID, "instance-a")
    val nonce = store.issueBootstrapNonce(HOST_ID, null)
    val ticket = store.finalizeBootstrapPayload(payload("instance-a", nonce), acceptedPushToken = null)
    val repository = NanoflowWidgetRepository(context, store)

    val model = assertNotNull(repository.buildAuthoritativeRenderModel(HOST_ID, ticket))
    assertEquals(context.getString(R.string.nanoflow_widget_sync_ready_title), model.title)
    assertEquals(false, model.showSetup)
    assertNull(store.readSummary(HOST_ID))
    assertEquals(HOST_ID, NanoflowWidgetPendingBootstrapRefreshStore(context).readAll().single().appWidgetId)

    store.clearBindingState()
    assertNull(repository.buildAuthoritativeRenderModel(HOST_ID, ticket))
  }

  @Test
  fun `pending refresh marker survives until its exact binding generation clears it`() = runBlocking {
    val store = newStore()
    store.persistInstanceId(HOST_ID, "instance-a")
    val nonce = store.issueBootstrapNonce(HOST_ID, null)
    store.finalizeBootstrapPayload(payload("instance-a", nonce), acceptedPushToken = null)

    context.widgetDataStore.edit { prefs ->
      prefs[stringPreferencesKey("binding.refreshPending.$HOST_ID")] = "6:123"
    }
    val pending = NanoflowWidgetPendingBootstrapRefreshStore(context)
    val currentEpoch = requireNotNull(store.readBindingMirror(context.widgetDataStore.data.first())).epoch
    val inactiveMarker = NanoflowWidgetPendingBootstrapRefresh(HOST_ID, 6, 123, currentEpoch)
    assertTrue(pending.readAll().isEmpty())
    pending.clear(inactiveMarker)
    assertTrue(pending.readAll().isEmpty())

    context.widgetDataStore.edit { prefs ->
      prefs[stringPreferencesKey("binding.refreshPending.$HOST_ID")] = "7:123"
    }
    pending.clear(inactiveMarker)
    assertEquals(7, pending.readAll().single().bindingGeneration)
    store.clearBindingState()
    assertTrue(pending.readAll().isEmpty())
  }

  @Test
  fun `finalization never clears a newer pending nonce`() = runBlocking {
    val store = newStore()
    store.persistInstanceId(HOST_ID, "instance-a")
    val staleNonce = store.issueBootstrapNonce(HOST_ID, null)
    val newerNonce = store.issueBootstrapNonce(HOST_ID, null)

    assertFailsWith<IllegalStateException> {
      store.finalizeBootstrapPayload(payload("instance-a", staleNonce), acceptedPushToken = null)
    }

    assertEquals(newerNonce, store.readPendingBootstrap(HOST_ID)?.nonce)
    assertNull(store.readBinding())
  }

  @Test
  fun `finalization rejects an instance that changed after the callback`() = runBlocking {
    val store = newStore()
    store.persistInstanceId(HOST_ID, "instance-current")
    val nonce = store.issueBootstrapNonce(HOST_ID, null)

    assertFailsWith<IllegalStateException> {
      store.finalizeBootstrapPayload(payload("instance-stale", nonce), acceptedPushToken = null)
    }

    assertEquals(nonce, store.readPendingBootstrap(HOST_ID)?.nonce)
    assertNull(store.readBinding())
  }

  @Test
  fun `recovery requires evidence of this secure commit even for the same binding generation`() = runBlocking {
    val secure = context.getSharedPreferences("widget-bootstrap-commit-fixture", Context.MODE_PRIVATE)
    val store = NanoflowWidgetStore(context, secure)
    store.seedWidgetBinding(payload("instance-a", "unused"), acceptedPushToken = null)
    val nonce = store.issueBootstrapNonce(HOST_ID, null)
    val commitKey = "binding.mirror.bootstrapCommit"
    context.widgetDataStore.edit { prefs ->
      prefs[stringPreferencesKey("binding.mirror.phase")] = "INVALIDATING"
      prefs[stringPreferencesKey(commitKey)] = "next-commit"
      prefs[intPreferencesKey("binding.mirror.bootstrapHost")] = HOST_ID
      prefs[stringPreferencesKey("binding.mirror.bootstrapInstance")] = "instance-a"
      prefs[stringPreferencesKey("binding.mirror.bootstrapNonce")] = nonce
    }

    assertNull(store.readBinding())
    assertEquals(nonce, store.readPendingBootstrap(HOST_ID)?.nonce)

    secure.edit().putString(commitKey, "next-commit").commit()
    assertEquals("device-a", store.readBinding()?.deviceId)
    assertNull(store.readPendingBootstrap(HOST_ID))
    assertEquals("device-a", store.readBinding()?.deviceId)
    assertEquals(7, NanoflowWidgetPendingBootstrapRefreshStore(context).readAll().single().bindingGeneration)
  }

  @Test
  fun `secure commit recovery finishes pending account ownership and instance registration`() = runBlocking {
    val store = newStore()
    val identity = store.ensureDeviceIdentity()
    val originalInstance = store.ensureInstanceId(HOST_ID)
    val existing = payload(originalInstance, "").copy(installationId = identity.installationId, deviceId = identity.deviceId)
    store.seedWidgetBinding(existing, acceptedPushToken = null)

    val scope = NanoflowWidgetOwnerScope(identity.installationId, identity.deviceId, HOST_ID.toString())
    val preparation = store.ownerBinding.prepare(HOST_ID, identity, null) as NanoflowWidgetOwnerPreparation.Ready
    val owner = UUID.randomUUID().toString()
    val newInstance = UUID.randomUUID().toString()
    val select = WidgetOwnerContextPayload(
      identity.installationId, identity.deviceId, HOST_ID.toString(),
      assertNotNull(preparation.state.pending).nonce, owner, newInstance,
    )
    assertTrue(store.ownerBinding.select(select, scope))
    val nonce = assertNotNull(store.readPendingBootstrap(HOST_ID)).nonce
    val completed = assertNotNull(store.ownerBinding.commit(
      existing.copy(
        instanceId = newInstance, bootstrapNonce = nonce, ownerUserId = owner,
        bootstrapPhase = NanoflowBootstrapContract.PHASE_REGISTER,
      ),
      context.widgetDataStore.data.first(),
    ))

    // Cut execution after the secure commit and before the activation DataStore edit.
    val commitKey = "binding.mirror.bootstrapCommit"
    context.widgetDataStore.edit { prefs ->
      prefs[stringPreferencesKey("binding.mirror.phase")] = "INVALIDATING"
      prefs[stringPreferencesKey(commitKey)] = "interrupted-register"
      prefs[intPreferencesKey("binding.mirror.bootstrapHost")] = HOST_ID
      prefs[stringPreferencesKey("binding.mirror.bootstrapInstance")] = newInstance
      prefs[stringPreferencesKey("binding.mirror.bootstrapNonce")] = nonce
      prefs.stageBootstrapOwnerCommit(completed)
    }
    assertTrue(securePreferences.edit().putString(commitKey, "interrupted-register").commit())

    val reloaded = newStore()
    assertEquals(identity.deviceId, reloaded.readBinding()?.deviceId)
    val snapshot = context.widgetDataStore.data.first()
    assertEquals(completed, NanoflowWidgetOwnerIdentity.decode(assertNotNull(snapshot[ownerIdentityKey(HOST_ID)]), scope))
    assertNull(completed.lastCommitted?.activationId)
    assertEquals(newInstance, reloaded.readInstanceId(HOST_ID))
    assertNull(snapshot[awaitingRegistrationInstanceKey(HOST_ID)])
    assertNull(snapshot[pendingBootstrapOwnerCommitKey])
    assertNull(reloaded.readPendingBootstrap(HOST_ID))
    assertEquals(7, NanoflowWidgetPendingBootstrapRefreshStore(context).readAll().single().bindingGeneration)
  }

  @Test
  fun `fenced register finalization persists activation id on the active instance`() = runBlocking {
    val store = newStore()
    val identity = store.ensureDeviceIdentity()
    val instance = store.ensureInstanceId(HOST_ID)
    val scope = NanoflowWidgetOwnerScope(identity.installationId, identity.deviceId, HOST_ID.toString())
    val prepared = store.ownerBinding.prepare(HOST_ID, identity, null) as NanoflowWidgetOwnerPreparation.Ready
    val owner = UUID.randomUUID().toString()
    val contextNonce = assertNotNull(prepared.state.pending).nonce
    assertTrue(store.ownerBinding.select(
      WidgetOwnerContextPayload(identity.installationId, identity.deviceId, HOST_ID.toString(), contextNonce, owner, instance),
      scope,
    ))
    val nonce = assertNotNull(store.readPendingBootstrap(HOST_ID)).nonce

    store.finalizeBootstrapPayload(
      payload(instance, nonce).copy(
        installationId = identity.installationId, deviceId = identity.deviceId,
        ownerUserId = owner, bootstrapPhase = NanoflowBootstrapContract.PHASE_REGISTER,
        widgetActivationId = nonce,
      ),
      acceptedPushToken = null,
    )

    val committed = assertNotNull(NanoflowWidgetOwnerIdentity.decode(
      assertNotNull(context.widgetDataStore.data.first()[ownerIdentityKey(HOST_ID)]), scope,
    ))
    assertEquals(nonce, committed.lastCommitted?.activationId)
    assertEquals(nonce, store.readCommittedActivationId(
      HOST_ID, instance, assertNotNull(store.readBinding()), identity,
    ))
    assertNull(store.readPendingBootstrap(HOST_ID))
  }

  @Test
  fun `same owner registration preserves sibling Focus selection across epoch advance`() = runBlocking {
    val store = newStore()
    val device = store.ensureDeviceIdentity()
    val owner = UUID.randomUUID().toString()
    val session = UUID.randomUUID().toString()

    suspend fun register(host: Int, registeringUser: String) {
      store.ensureInstanceId(host)
      val prepared = store.ownerBinding.prepare(host, device, null) as NanoflowWidgetOwnerPreparation.Ready
      val scope = NanoflowWidgetOwnerScope(device.installationId, device.deviceId, host.toString())
      val instance = UUID.randomUUID().toString()
      assertTrue(store.ownerBinding.select(
        WidgetOwnerContextPayload(device.installationId, device.deviceId, host.toString(),
          assertNotNull(prepared.state.pending).nonce, registeringUser, instance),
        scope,
      ))
      val nonce = assertNotNull(store.readPendingBootstrap(host)).nonce
      store.finalizeBootstrapPayload(payload(instance, nonce).copy(
        installationId = device.installationId, deviceId = device.deviceId, hostInstanceId = host.toString(),
        ownerUserId = registeringUser, bootstrapPhase = NanoflowBootstrapContract.PHASE_REGISTER,
      ), acceptedPushToken = null)
    }

    register(HOST_ID, owner)
    val before = assertNotNull(store.readBindingMirror(context.widgetDataStore.data.first()))
    val instanceId = assertNotNull(store.readInstanceId(HOST_ID))
    context.widgetDataStore.edit {
      it[legacyWidgetFocusSelectionKey(HOST_ID)] = "${before.epoch}:$instanceId:$session"
    }
    register(HOST_ID + 1, owner)
    val retained = assertNotNull(store.readFocusSelection(HOST_ID))
    assertEquals(before.epoch + 1, retained.bindingEpoch)
    assertEquals(instanceId, retained.instanceId)
    assertEquals(session, retained.sessionId)

    register(HOST_ID + 2, UUID.randomUUID().toString())
    assertNull(store.readFocusSelection(HOST_ID))
  }

  @Test
  fun `late registration for another widget cannot replace a newer device generation`() = runBlocking {
    val store = newStore()
    val olderHost = HOST_ID + 1
    val instance = store.ensureInstanceId(olderHost)
    val nonce = store.issueBootstrapNonce(olderHost, null)
    store.seedWidgetBinding(payload("newer-instance", "").copy(bindingGeneration = 8), acceptedPushToken = null)

    assertFailsWith<IllegalStateException> {
      store.finalizeBootstrapPayload(payload(instance, nonce).copy(hostInstanceId = olderHost.toString()), acceptedPushToken = null)
    }

    assertEquals(8, store.readBinding()?.bindingGeneration)
    assertEquals("newer-instance", store.readInstanceId(HOST_ID))
    assertEquals(nonce, store.readPendingBootstrap(olderHost)?.nonce)
    assertEquals(instance, store.readInstanceId(olderHost))
  }

  @Test
  fun `finalization rejects a foreign supabase endpoint before any secure write`() = runBlocking {
    val store = newStore()
    store.persistInstanceId(HOST_ID, "instance-a")
    val nonce = store.issueBootstrapNonce(HOST_ID, null)

    assertFailsWith<IllegalArgumentException> {
      store.finalizeBootstrapPayload(
        payload("instance-a", nonce).copy(supabaseUrl = "https://evil.example.com"),
        acceptedPushToken = null,
      )
    }

    assertTrue(securePreferences.all.isEmpty())
    assertNull(store.readBinding())
    assertEquals(nonce, store.readPendingBootstrap(HOST_ID)?.nonce)
  }

  @Test
  fun `finalization rejects the placeholder supabase endpoint before any secure write`() = runBlocking {
    val store = newStore()
    store.persistInstanceId(HOST_ID, "instance-a")
    val nonce = store.issueBootstrapNonce(HOST_ID, null)

    assertFailsWith<IllegalArgumentException> {
      store.finalizeBootstrapPayload(
        payload("instance-a", nonce).copy(supabaseUrl = "https://your-project.supabase.co"),
        acceptedPushToken = null,
      )
    }

    assertTrue(securePreferences.all.isEmpty())
    assertNull(store.readBinding())
  }

  @Test
  fun `finalization rejects a different hosted project before any secure write`() = runBlocking {
    val store = newStore()
    store.persistInstanceId(HOST_ID, "instance-a")
    val nonce = store.issueBootstrapNonce(HOST_ID, null)

    assertFailsWith<IllegalArgumentException> {
      store.finalizeBootstrapPayload(
        payload("instance-a", nonce).copy(supabaseUrl = "https://otheraccount.supabase.co"),
        acceptedPushToken = null,
      )
    }

    assertTrue(securePreferences.all.isEmpty())
    assertNull(store.readBinding())
    assertEquals(nonce, store.readPendingBootstrap(HOST_ID)?.nonce)
  }

  @Test
  fun `finalization records the valid pin when the callback omits the endpoint`() = runBlocking {
    val store = newStore()
    store.persistInstanceId(HOST_ID, "instance-a")
    val nonce = store.issueBootstrapNonce(HOST_ID, null)

    store.finalizeBootstrapPayload(
      payload("instance-a", nonce).copy(supabaseUrl = null),
      acceptedPushToken = null,
    )

    assertEquals(testWidgetSupabaseUrl(), store.readRuntimeSupabaseUrl())
    assertEquals(
      testWidgetSupabaseUrl(),
      NanoflowWidgetEndpointPolicy.requireRequestOrigin(store.readRuntimeSupabaseUrl()),
    )
  }

  private fun payload(instanceId: String, nonce: String) = WidgetBootstrapPayload(
    widgetToken = "widget-token-a",
    installationId = "installation-a",
    deviceId = "device-a",
    supabaseUrl = testWidgetSupabaseUrl(),
    bindingGeneration = 7,
    expiresAt = "2035-01-01T00:00:00Z",
    bootstrapNonce = nonce,
    instanceId = instanceId,
    hostInstanceId = HOST_ID.toString(),
  )

  private companion object {
    const val HOST_ID = 901
  }
}
