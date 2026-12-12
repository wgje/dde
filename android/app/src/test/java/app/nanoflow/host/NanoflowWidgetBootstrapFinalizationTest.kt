package app.nanoflow.host

import android.content.Context
import androidx.datastore.preferences.core.edit
import androidx.datastore.preferences.core.edit
import androidx.datastore.preferences.core.intPreferencesKey
import androidx.datastore.preferences.core.stringPreferencesKey
import androidx.test.core.app.ApplicationProvider
import kotlinx.coroutines.runBlocking
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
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

    pending.clear(HOST_ID, 6)
    assertEquals(1, pending.readAll().size)
    pending.clear(HOST_ID, 7)
    assertTrue(pending.readAll().isEmpty())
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
    assertTrue(pending.readAll().isEmpty())
    pending.clear(HOST_ID, 6)
    assertTrue(pending.readAll().isEmpty())

    context.widgetDataStore.edit { prefs ->
      prefs[stringPreferencesKey("binding.refreshPending.$HOST_ID")] = "7:123"
    }
    pending.clear(HOST_ID, 6)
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
