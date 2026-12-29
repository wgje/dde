package app.nanoflow.host

import android.content.Context
import androidx.datastore.preferences.core.edit
import androidx.datastore.preferences.core.stringPreferencesKey
import java.util.UUID
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import org.junit.Before
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class NanoflowWidgetUninstallOutboxTest {
  private lateinit var context: Context

  @Before
  fun setUp(): Unit = runBlocking {
    context = RuntimeEnvironment.getApplication()
    context.widgetDataStore.edit { it.clear() }
  }

  private fun intent(
    host: Int = 313,
    instanceId: String = UUID.randomUUID().toString(),
    activationId: String? = null,
  ) =
    NanoflowWidgetUninstallIntent(
      operationId = UUID.randomUUID().toString(),
      appWidgetId = host,
      instanceId = instanceId,
      activationId = activationId,
      hostInstanceId = host.toString(),
      sizeBucket = "4x2",
      deviceId = UUID.randomUUID().toString(),
      installationId = UUID.randomUUID().toString(),
      bindingGeneration = 7,
      apiOrigin = "https://example.supabase.co",
      createdAtMs = 1_800_000_000_000L,
    )

  @Test
  fun `the same open incarnation is persisted once and a new incarnation is accepted`(): Unit = runBlocking {
    val outbox = NanoflowWidgetUninstallOutbox(context)
    val first = intent()
    assertTrue(outbox.put(first))
    assertTrue(!outbox.put(first.copy(operationId = UUID.randomUUID().toString())))
    assertEquals(listOf(first.operationId), outbox.read().map { it.operationId })

    val recreated = intent(host = first.appWidgetId)
    assertTrue(outbox.put(recreated))
    assertEquals(2, outbox.read().size)
  }

  @Test
  fun `same host and generation with a different activation is a distinct incarnation`(): Unit = runBlocking {
    val outbox = NanoflowWidgetUninstallOutbox(context)
    val first = intent(activationId = UUID.randomUUID().toString())
    assertTrue(outbox.put(first))
    assertFalse(outbox.put(first.copy(operationId = UUID.randomUUID().toString())))
    assertTrue(outbox.put(first.copy(
      operationId = UUID.randomUUID().toString(),
      activationId = UUID.randomUUID().toString(),
    )))
    assertEquals(2, outbox.read().size)
  }

  @Test
  fun `legacy outbox rows without activation id remain readable`(): Unit = runBlocking {
    val outbox = NanoflowWidgetUninstallOutbox(context)
    outbox.put(intent())
    val key = stringPreferencesKey("uninstall.outbox.v1")
    val raw = assertNotNull(context.widgetDataStore.data.first()[key])
    val legacy = raw.replace("\"activationId\":null,", "")
    assertTrue(legacy != raw)
    context.widgetDataStore.edit { it[key] = legacy }
    assertNull(outbox.read().single().activationId)
  }

  @Test
  fun `terminal evidence leaves the retry queue and never blocks a later capture`(): Unit = runBlocking {
    val outbox = NanoflowWidgetUninstallOutbox(context)
    val activationId = UUID.randomUUID().toString()
    val first = intent(activationId = activationId)
    outbox.put(first)
    assertTrue(outbox.claim(first.operationId) is NanoflowWidgetUninstallClaim.Claimed)
    outbox.markTerminal(first.operationId, "BINDING_GENERATION_MISMATCH", 409)

    assertTrue(outbox.read().isEmpty())
    assertTrue(!outbox.hasOpen())
    val evidence = outbox.readTerminalEvidence().single()
    assertEquals("BINDING_GENERATION_MISMATCH", evidence.code)
    assertEquals(409, evidence.statusCode)
    assertEquals(activationId, evidence.activationId)

    outbox.put(first.copy(operationId = UUID.randomUUID().toString()))
    assertEquals(1, outbox.read().size)
  }

  @Test
  fun `claim is single owner and a failed attempt releases the intent`(): Unit = runBlocking {
    val outbox = NanoflowWidgetUninstallOutbox(context)
    val pending = intent()
    outbox.put(pending)

    val claimed = outbox.claim(pending.operationId)
    assertTrue(claimed is NanoflowWidgetUninstallClaim.Claimed)
    assertEquals("processing", (claimed as NanoflowWidgetUninstallClaim.Claimed).intent.status)
    assertEquals(1, claimed.intent.attemptCount)
    assertEquals(NanoflowWidgetUninstallClaim.Busy, outbox.claim(pending.operationId))

    outbox.markFailed(pending.operationId, "TRANSPORT_ERROR")
    val failed = outbox.read().single()
    assertEquals("failed", failed.status)
    assertEquals("TRANSPORT_ERROR", failed.lastError)
    assertTrue(outbox.hasOpen())

    assertTrue(outbox.remove(pending.operationId))
    assertTrue(outbox.read().isEmpty())
    assertTrue(!outbox.hasOpen())
  }

  @Test
  fun `a busy admission releases the speculative attempt`(): Unit = runBlocking {
    val outbox = NanoflowWidgetUninstallOutbox(context)
    val pending = intent()
    outbox.put(pending)
    assertTrue(outbox.claim(pending.operationId) is NanoflowWidgetUninstallClaim.Claimed)

    outbox.releaseAttempt(pending.operationId, "TRANSPORT_BUSY")

    val released = outbox.read().single()
    assertEquals("failed", released.status)
    assertEquals(0, released.attemptCount)
    assertEquals("TRANSPORT_BUSY", released.lastError)
  }

  @Test
  fun `a stale processing claim from this runtime is reclaimable after the lease`(): Unit = runBlocking {
    val outbox = NanoflowWidgetUninstallOutbox(context)
    val now = System.currentTimeMillis()
    val fresh = intent(host = 330).copy(
      status = "processing",
      attemptCount = 1,
      processingRuntimeId = NanoflowWidgetUninstallRuntime.id,
      updatedAtMs = now,
    )
    outbox.put(fresh)
    assertEquals(NanoflowWidgetUninstallClaim.Busy, outbox.claim(fresh.operationId))

    val stale = intent(host = 331).copy(
      status = "processing",
      attemptCount = 1,
      processingRuntimeId = NanoflowWidgetUninstallRuntime.id,
      updatedAtMs = now - WIDGET_UNINSTALL_PROCESSING_LEASE_MS - 1,
    )
    outbox.put(stale)
    assertTrue(outbox.claim(stale.operationId) is NanoflowWidgetUninstallClaim.Claimed)
  }

  @Test
  fun `the recovery wake is fail-safe and keeps the committed intent`(): Unit = runBlocking {
    val outbox = NanoflowWidgetUninstallOutbox(context)
    val pending = intent()
    outbox.put(pending)

    NanoflowWidgetUninstallRecovery.resumeIfNeeded(context)

    assertEquals(listOf(pending.operationId), outbox.read().map { it.operationId })
  }

  @Test
  fun `an exhausted retry budget becomes bounded terminal evidence`(): Unit = runBlocking {
    val outbox = NanoflowWidgetUninstallOutbox(context)
    val exhausted = intent().copy(
      status = "failed",
      attemptCount = MAX_WIDGET_UNINSTALL_ATTEMPTS,
      lastError = "TRANSPORT_ERROR",
    )
    outbox.put(exhausted)

    assertEquals(NanoflowWidgetUninstallClaim.Exhausted, outbox.claim(exhausted.operationId))
    assertTrue(outbox.read().isEmpty())
    val evidence = outbox.readTerminalEvidence().single()
    assertEquals("RETRY_EXHAUSTED:TRANSPORT_ERROR", evidence.code)
    assertEquals(MAX_WIDGET_UNINSTALL_ATTEMPTS, evidence.attemptCount)

    outbox.put(intent(host = exhausted.appWidgetId))
    assertEquals(1, outbox.read().size, "exhausted evidence must not block a new capture")
  }
}
