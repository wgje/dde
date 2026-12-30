package app.nanoflow.host

import android.content.Context
import android.content.SharedPreferences
import androidx.datastore.preferences.core.edit
import java.util.UUID
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class NanoflowWidgetFocusActionIdentityRequestTest {
  private data class Fixture(
    val context: Context,
    val store: NanoflowWidgetStore,
    val secure: SharedPreferences,
    val appWidgetId: Int,
    val taskId: String,
    val focusSessionId: String,
    val deviceId: String,
    val generation: Int,
    val instanceId: String,
    val activationId: String?,
  )

  @Test
  fun `actual focus requests carry captured instance and activation while receipt stays legacy`() = runBlocking {
    withFixture(withActivation = true) { fixture ->
      val bodies = mutableListOf<JsonObject>()
      val repository = repository(fixture, bodies)
      val completeOperation = UUID.randomUUID().toString()
      val waitOperation = UUID.randomUUID().toString()
      val promoteOperation = UUID.randomUUID().toString()
      val legacyOperation = UUID.randomUUID().toString()
      val event = event(fixture, completeOperation)
      val waitStartedAt = java.time.Instant.parse("2026-12-30T04:00:00Z")
      val waitBaseline = "2026-12-30T03:59:58.123456+00:00"
      val waitEvent = event.copy(
        operationId = waitOperation,
        focusAction = "wait-front",
        waitMinutes = 5,
        createdAtMs = waitStartedAt.toEpochMilli(),
        focusSessionUpdatedAt = waitBaseline,
      )
      val promoteEvent = event.copy(operationId = promoteOperation, focusAction = "promote-secondary", targetIndex = 0)
      val receiptEvent = event.copy(attemptCount = 2)

      assertTrue(repository.completeFrontFocusTask(
        fixture.appWidgetId, fixture.taskId, completeOperation, fixture.generation, fixture.focusSessionId, event,
      ))
      assertTrue(repository.suspendFrontFocusTask(
        fixture.appWidgetId, fixture.taskId, 5, waitOperation, fixture.generation, fixture.focusSessionId, waitEvent,
      ))
      assertTrue(repository.promoteFocusSecondaryTask(
        fixture.appWidgetId, fixture.taskId, promoteOperation, fixture.generation, fixture.focusSessionId, promoteEvent,
      ))
      assertNull(repository.settlePreviouslyAttemptedFocusAction(receiptEvent))
      assertTrue(repository.completeFrontFocusTask(
        fixture.appWidgetId, fixture.taskId, legacyOperation, fixture.generation, fixture.focusSessionId,
      ))

      assertEquals(
        listOf("complete-front", "wait-front", "promote-secondary", "inspect-receipt", "complete-front"),
        bodies.map { it.getValue("action").jsonPrimitive.content },
      )
      bodies.take(3).forEach { body ->
        assertEquals(fixture.instanceId, body.getValue("instanceId").jsonPrimitive.content)
        assertEquals(fixture.activationId, body.getValue("activationId").jsonPrimitive.content)
      }
      assertEquals(waitStartedAt.toString(), bodies[1].getValue("actionAt").jsonPrimitive.content)
      assertEquals(waitBaseline, bodies[1].getValue("focusSessionUpdatedAt").jsonPrimitive.content)
      assertFalse(bodies[0].containsKey("actionAt"))
      assertFalse(bodies[2].containsKey("actionAt"))
      assertFalse(bodies[3].containsKey("instanceId"))
      assertFalse(bodies[3].containsKey("activationId"))
      assertFalse(bodies[3].containsKey("focusSessionUpdatedAt"))
      assertFalse(bodies[4].containsKey("instanceId"))
      assertFalse(bodies[4].containsKey("activationId"))
    }
  }

  @Test
  fun `optimistic replay preserves an already elapsed wait deadline`() = runBlocking {
    withFixture(withActivation = true) { fixture ->
      val repository = repository(fixture, mutableListOf())
      val started = java.time.Instant.parse("2025-01-01T10:00:00Z")
      repository.applyOptimisticFocusWait(fixture.appWidgetId, fixture.taskId, 15, started.toEpochMilli())
      val summary = assertNotNull(fixture.store.readSummary(fixture.appWidgetId))
      val waiting = summary.commandCenter.slots.single { it.taskId == fixture.taskId }
      assertEquals(15, waiting.waitMinutes)
      assertEquals("2025-01-01T10:15:00Z", waiting.waitEndAt)
      assertTrue(waiting.waitExpired == true)
    }
  }

  @Test
  fun `empty activation is omitted while instance identity is still sent`() = runBlocking {
    withFixture(withActivation = false) { fixture ->
      val bodies = mutableListOf<JsonObject>()
      val repository = repository(fixture, bodies)
      val operation = UUID.randomUUID().toString()
      val event = event(fixture, operation)

      assertTrue(repository.completeFrontFocusTask(
        fixture.appWidgetId, fixture.taskId, operation, fixture.generation, fixture.focusSessionId, event,
      ))

      val body = bodies.single()
      assertEquals(fixture.instanceId, body.getValue("instanceId").jsonPrimitive.content)
      assertFalse(body.containsKey("activationId"))
    }
  }

  @Test
  fun `historical receipt lookup remains available after the installation identity changed`() = runBlocking {
    withFixture(withActivation = true) { fixture ->
      val bodies = mutableListOf<JsonObject>()
      val repository = repository(fixture, bodies) { body ->
        val action = body["receiptAction"]?.jsonPrimitive?.content
          ?: body.getValue("action").jsonPrimitive.content
        val operationId = body.getValue("operationId").jsonPrimitive.content
        val taskId = body.getValue("taskId").jsonPrimitive.content
        NanoflowWidgetRepository.HttpResponse(
          200,
          """{"operationId":"$operationId","taskId":"$taskId","action":"$action","receiptOnly":true,"ok":true}""",
        )
      }
      val staleEvent = event(fixture, UUID.randomUUID().toString()).copy(
        attemptCount = 2,
        appWidgetActivationId = UUID.randomUUID().toString(),
      )

      val delivery = repository.settlePreviouslyAttemptedFocusAction(staleEvent)

      assertTrue(delivery is NanoflowWidgetFocusMutationDelivery.NoPublication)
      assertTrue(delivery.remoteConfirmed)
      assertFalse(bodies.single().containsKey("instanceId"))
      assertFalse(bodies.single().containsKey("activationId"))
    }
  }

  private suspend fun withFixture(withActivation: Boolean, run: suspend (Fixture) -> Unit) {
    val context = RuntimeEnvironment.getApplication()
    context.widgetDataStore.edit { it.clear() }
    val secure = context.getSharedPreferences("focus-request-identity-${UUID.randomUUID()}", Context.MODE_PRIVATE)
    secure.edit().clear().commit()
    val store = NanoflowWidgetStore(context, secure)
    val appWidgetId = if (withActivation) 711 else 712
    val generation = if (withActivation) 71 else 72
    val device = store.ensureDeviceIdentity()
    val instanceId = store.ensureInstanceId(appWidgetId)
    val scope = NanoflowWidgetOwnerScope(device.installationId, device.deviceId, appWidgetId.toString())
    val preparation = store.ownerBinding.prepare(appWidgetId, device, null) as NanoflowWidgetOwnerPreparation.Ready
    val owner = UUID.randomUUID().toString()
    assertTrue(store.ownerBinding.select(
      WidgetOwnerContextPayload(
        device.installationId, device.deviceId, appWidgetId.toString(),
        assertNotNull(preparation.state.pending).nonce, owner, instanceId,
      ),
      scope,
    ))
    val nonce = assertNotNull(store.readPendingBootstrap(appWidgetId)).nonce
    store.finalizeBootstrapPayload(
      WidgetBootstrapPayload(
        widgetToken = "widget-token-${device.deviceId}",
        installationId = device.installationId,
        deviceId = device.deviceId,
        supabaseUrl = testWidgetSupabaseUrl(),
        bindingGeneration = generation,
        expiresAt = "2035-01-01T00:00:00Z",
        bootstrapNonce = nonce,
        instanceId = instanceId,
        hostInstanceId = appWidgetId.toString(),
        bootstrapPhase = NanoflowBootstrapContract.PHASE_REGISTER,
        ownerUserId = owner,
        widgetActivationId = nonce.takeIf { withActivation },
      ),
      acceptedPushToken = null,
    )
    val replayIdentity = assertNotNull(store.readWidgetReplayIdentity(appWidgetId, device.deviceId))
    assertEquals(instanceId, replayIdentity.instanceId)
    assertEquals(nonce.takeIf { withActivation }, replayIdentity.activationId)
    val focusSessionId = UUID.randomUUID().toString()
    val taskId = UUID.randomUUID().toString()
    val summary = WidgetSummaryResponse(
      trustState = "verified",
      sourceState = "cloud-confirmed",
      focus = WidgetFocusSummary(active = true, valid = true, focusSessionId = focusSessionId),
      commandCenter = WidgetCommandCenterSummary(
        slots = listOf(WidgetCommandCenterSlot(taskId = taskId, valid = true, position = 1)),
      ),
    )
    assertNotNull(store.commitAuthoritativeRefresh(
      store.beginAuthoritativeRefresh(appWidgetId).ticket,
      NanoflowWidgetAuthoritativeRefreshCommit(summary),
    ))
    val fixture = Fixture(
      context = context,
      store = store,
      secure = secure,
      appWidgetId = appWidgetId,
      taskId = taskId,
      focusSessionId = focusSessionId,
      deviceId = device.deviceId,
      generation = generation,
      instanceId = instanceId,
      activationId = nonce.takeIf { withActivation },
    )
    try {
      run(fixture)
    } finally {
      store.clearBindingState()
      context.widgetDataStore.edit { it.clear() }
      secure.edit().clear().commit()
    }
  }

  private fun repository(
    fixture: Fixture,
    bodies: MutableList<JsonObject>,
    response: (JsonObject) -> NanoflowWidgetRepository.HttpResponse = { body ->
      val action = body.getValue("action").jsonPrimitive.content
      val operationId = body.getValue("operationId").jsonPrimitive.content
      val taskId = body.getValue("taskId").jsonPrimitive.content
      if (action == "inspect-receipt") {
        NanoflowWidgetRepository.HttpResponse(
          404,
          """{"operationId":"$operationId","receiptOnly":true,"code":"RECEIPT_NOT_FOUND"}""",
        )
      } else {
        NanoflowWidgetRepository.HttpResponse(
          200,
          """{"ok":true,"operationId":"$operationId","action":"$action","taskId":"$taskId"}""",
        )
      }
    },
  ) = NanoflowWidgetRepository(
    context = fixture.context,
    store = fixture.store,
    focusActionTransport = { _, _, rawBody ->
      val body = Json.parseToJsonElement(rawBody).jsonObject
      bodies += body
      response(body)
    },
    summaryTransport = { _, _, _ -> error("summary transport must not run") },
  )

  private fun event(fixture: Fixture, operationId: String) = NanoflowWidgetReplayEvent(
    eventId = UUID.randomUUID().toString(),
    operationId = operationId,
    kind = "focus-action",
    appWidgetId = fixture.appWidgetId,
    focusAction = NanoflowWidgetActionFactory.FOCUS_ACTION_COMPLETE,
    focusSessionId = fixture.focusSessionId,
    taskId = fixture.taskId,
    waitMinutes = 1,
    targetIndex = 0,
    ownerDeviceId = fixture.deviceId,
    bindingGeneration = fixture.generation,
    appWidgetInstanceId = fixture.instanceId,
    appWidgetActivationId = fixture.activationId,
    createdAtMs = 1L,
    updatedAtMs = 1L,
  )
}
