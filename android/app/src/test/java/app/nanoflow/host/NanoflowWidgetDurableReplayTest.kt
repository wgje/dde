package app.nanoflow.host

import java.util.UUID
import android.content.Context
import android.content.Intent
import android.content.SharedPreferences
import androidx.datastore.preferences.core.booleanPreferencesKey
import androidx.work.BackoffPolicy
import androidx.work.ExistingWorkPolicy
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.ListenableWorker
import androidx.work.Configuration
import androidx.work.NetworkType
import androidx.work.WorkInfo
import androidx.work.workDataOf
import androidx.work.WorkManager
import androidx.work.testing.TestListenableWorkerBuilder
import androidx.work.testing.SynchronousExecutor
import androidx.work.testing.WorkManagerTestInitHelper
import androidx.datastore.preferences.core.edit
import androidx.datastore.preferences.core.intPreferencesKey
import androidx.datastore.preferences.core.longPreferencesKey
import androidx.datastore.preferences.core.stringPreferencesKey
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.selects.select
import kotlinx.coroutines.withTimeout
import java.util.concurrent.TimeUnit
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.robolectric.RuntimeEnvironment
import org.junit.Before
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertFailsWith
import kotlin.test.assertTrue

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class NanoflowWidgetDurableReplayTest {
  @Before
  fun clearReplayArchiveFiles() {
    NanoflowWidgetReplayArchiveStore(RuntimeEnvironment.getApplication()).clearForTest()
  }

  @Test
  fun `focus hint survives worker retry and event id replay is idempotent after store recreation`() = runBlocking {
    withBoundStore("device-durable-replay", 18, 14_014) { context, firstStore, securePreferences, appWidgetId ->
      val event = focusHint(true, "session-durable", 400, "event-durable", "device-durable-replay", 18)
      var renderAttempts = 0
      val firstAttempt = NanoflowWidgetFocusHintOrchestrator(
        enumerateWidgetIds = { intArrayOf(appWidgetId) },
        persist = firstStore::persistPendingFocusActiveHint,
        render = { _, _ ->
          renderAttempts += 1
          error("synthetic process interruption after durable persist")
        },
      ).run(event)
      assertEquals(NanoflowWidgetFocusHintOutcome.RETRY, firstAttempt)

      val afterRestart = NanoflowWidgetStore(context, securePreferences)
      val durable = context.widgetDataStore.data.first()
      assertEquals("event-durable", durable[stringPreferencesKey("instance.$appWidgetId.pendingFocusEventId")])
      assertEquals(400L, durable[longPreferencesKey("instance.$appWidgetId.pendingFocusRevisionMicros")])
      assertEquals("device-durable-replay", durable[stringPreferencesKey("instance.$appWidgetId.pendingFocusDeviceId")])
      assertEquals(18, durable[intPreferencesKey("instance.$appWidgetId.pendingFocusBindingGeneration")])
      assertEquals("session-durable", afterRestart.readPendingFocusActiveHint(appWidgetId)?.sessionId)

      val retry = NanoflowWidgetFocusHintOrchestrator(
        enumerateWidgetIds = { intArrayOf(appWidgetId) },
        persist = afterRestart::persistPendingFocusActiveHint,
        render = { _, _ -> renderAttempts += 1 },
      ).run(event)
      assertEquals(NanoflowWidgetFocusHintOutcome.SUCCESS, retry)
      assertEquals(2, renderAttempts)

      assertEquals(
        NanoflowWidgetFocusHintDecision.REPLAY,
        afterRestart.persistPendingFocusActiveHint(appWidgetId, event),
      )
      val replayed = context.widgetDataStore.data.first()
      assertEquals("event-durable", replayed[stringPreferencesKey("instance.$appWidgetId.pendingFocusEventId")])
      assertEquals("session-durable", replayed[stringPreferencesKey("instance.$appWidgetId.pendingFocusSessionHint")])
      assertEquals(400L, replayed[longPreferencesKey("instance.$appWidgetId.pendingFocusRevisionMicros")])

      val repeatedEventId = event.copy(active = false, sessionId = "session-rewritten", revisionMicros = 401)
      assertEquals(
        NanoflowWidgetFocusHintDecision.CONFLICT,
        afterRestart.persistPendingFocusActiveHint(appWidgetId, repeatedEventId),
      )
      val repeated = context.widgetDataStore.data.first()
      assertEquals("event-durable", repeated[stringPreferencesKey("instance.$appWidgetId.pendingFocusEventId")])
      assertEquals(true, repeated[booleanPreferencesKey("instance.$appWidgetId.pendingFocusActiveHint")])
      assertEquals("session-durable", repeated[stringPreferencesKey("instance.$appWidgetId.pendingFocusSessionHint")])
      assertEquals(400L, repeated[longPreferencesKey("instance.$appWidgetId.pendingFocusRevisionMicros")])
      assertEquals(true, repeated[booleanPreferencesKey("instance.$appWidgetId.pendingFocusAmbiguous")])
      assertEquals(false, repeated[booleanPreferencesKey("instance.$appWidgetId.pendingFocusProjectable")])
      assertNull(NanoflowWidgetStore(context, securePreferences).readPendingFocusActiveHint(appWidgetId))

      val stale = event.copy(revisionMicros = 399, eventId = "event-stale")
      assertEquals(NanoflowWidgetFocusHintDecision.IGNORED, afterRestart.persistPendingFocusActiveHint(appWidgetId, stale))
      assertEquals("event-durable", context.widgetDataStore.data.first()[stringPreferencesKey("instance.$appWidgetId.pendingFocusEventId")])

      val equalRevisionConflict = event.copy(active = false, eventId = "event-conflict")
      assertEquals(
        NanoflowWidgetFocusHintDecision.CONFLICT,
        afterRestart.persistPendingFocusActiveHint(appWidgetId, equalRevisionConflict),
      )
      val quarantined = context.widgetDataStore.data.first()
      assertEquals("event-durable", quarantined[stringPreferencesKey("instance.$appWidgetId.pendingFocusEventId")])
      assertEquals(true, quarantined[booleanPreferencesKey("instance.$appWidgetId.pendingFocusAmbiguous")])
      assertEquals(false, quarantined[booleanPreferencesKey("instance.$appWidgetId.pendingFocusProjectable")])
      assertNull(NanoflowWidgetStore(context, securePreferences).readPendingFocusActiveHint(appWidgetId))

      assertEquals(
        NanoflowWidgetFocusHintDecision.CONFLICT,
        afterRestart.persistPendingFocusActiveHint(appWidgetId, equalRevisionConflict),
      )
      assertEquals(quarantined, context.widgetDataStore.data.first())

      val newerEvent = event.copy(active = false, sessionId = "session-next", revisionMicros = 402, eventId = "event-next")
      assertEquals(
        NanoflowWidgetFocusHintDecision.APPLIED,
        afterRestart.persistPendingFocusActiveHint(appWidgetId, newerEvent),
      )
      assertEquals(
        NanoflowWidgetFocusHintDecision.IGNORED,
        afterRestart.persistPendingFocusActiveHint(appWidgetId, event.copy(revisionMicros = 401, eventId = "event-older")),
      )
      assertEquals("event-next", context.widgetDataStore.data.first()[stringPreferencesKey("instance.$appWidgetId.pendingFocusEventId")])
      assertEquals(402L, afterRestart.readPendingFocusActiveHint(appWidgetId)?.revisionMicros)
    }
  }

  @Test
  fun `focus action replay preserves operation identity and serializes B371 fields`() = runBlocking {
    val event = focusActionEvent(
      eventId = "focus-event",
      operationId = "00000000-0000-4000-8000-000000000377",
      appWidgetId = 7,
      focusAction = NanoflowWidgetActionFactory.FOCUS_ACTION_COMPLETE,
      taskId = "task-focus",
      waitMinutes = 1,
      ownerDeviceId = "device-focus",
      bindingGeneration = 12,
    ).copy(focusSessionId = "00000000-0000-4000-8000-000000000378")
    val replayStore = NanoflowWidgetReplayStore(RuntimeEnvironment.getApplication())
    replayStore.persist(event)
    assertNull(replayStore.claim(event.copy(focusSessionId = "00000000-0000-4000-8000-000000000399"), "runtime-focus"))
    val recovered = replayStore.takeover("device-focus", 12, "runtime-focus").single()
    assertEquals(event.operationId, recovered.operationId)
    assertEquals(event.focusAction, recovered.focusAction)
    assertEquals(event.focusSessionId, recovered.focusSessionId)
    assertEquals(event.taskId, recovered.taskId)
    assertEquals(12, recovered.bindingGeneration)

    val payload = WidgetFocusPromoteRequestPayload(
      action = event.focusAction!!,
      taskId = event.taskId,
      waitMinutes = event.waitMinutes,
      operationId = event.operationId,
      originBindingGeneration = event.bindingGeneration,
      focusSessionId = recovered.focusSessionId,
    )
    val json = Json.parseToJsonElement(Json.encodeToString(WidgetFocusPromoteRequestPayload.serializer(), payload)).jsonObject
    assertEquals(event.operationId, json.getValue("operationId").jsonPrimitive.content)
    assertEquals("12", json.getValue("originBindingGeneration").jsonPrimitive.content)
    assertEquals(event.focusSessionId, json.getValue("focusSessionId").jsonPrimitive.content)

    val reply = """{"operationId":"${event.operationId}","taskId":"${event.taskId}","action":"complete-front","receiptOnly":true,"ok":true}"""
    assertEquals(NanoflowWidgetFocusReplayDisposition.CONFIRMED,
      classifyWidgetFocusReceipt(200, reply, recovered, "complete-front")?.toReplayDisposition())
    assertEquals(NanoflowWidgetFocusReplayDisposition.RETRY,
      classifyWidgetFocusReceipt(200, reply.replace(event.operationId, "different"), recovered, "complete-front")?.toReplayDisposition())
    assertNull(classifyWidgetFocusReceipt(404,
      """{"operationId":"${event.operationId}","receiptOnly":true,"code":"RECEIPT_NOT_FOUND"}""", recovered, "complete-front"))
    assertEquals(NanoflowWidgetFocusReplayDisposition.RETRY,
      classifyWidgetFocusReceipt(503, "{}", recovered, "complete-front")?.toReplayDisposition())
    for (code in listOf(
      "FOCUS_TARGET_CHANGED",
      "FOCUS_SESSION_MISMATCH",
      "ALREADY_FRONT",
      "OPERATION_ID_CONFLICT",
      "BINDING_GENERATION_MISMATCH",
    )) {
      val rejection = """{"operationId":"${event.operationId}","receiptOnly":true,"code":"$code"}"""
      assertEquals(NanoflowWidgetFocusReplayDisposition.REJECTED,
        classifyWidgetFocusReceipt(409, rejection, recovered, "complete-front")?.toReplayDisposition())
      assertEquals(NanoflowWidgetFocusReplayDisposition.RETRY,
        classifyWidgetFocusReceipt(503, rejection, recovered, "complete-front")?.toReplayDisposition())
    }
    for (code in listOf("FOCUS_TARGET_NOT_FOUND", "SECONDARY_TASK_NOT_FOUND")) {
      val rejection = """{"operationId":"${event.operationId}","receiptOnly":true,"code":"$code"}"""
      assertEquals(NanoflowWidgetFocusReplayDisposition.REJECTED,
        classifyWidgetFocusReceipt(404, rejection, recovered, "complete-front")?.toReplayDisposition())
    }
    for (code in listOf("INVALID_FOCUS_SESSION_ID", "INVALID_BINDING_GENERATION", "INVALID_OPERATION_ID")) {
      val rejection = """{"code":"$code"}"""
      assertEquals(NanoflowWidgetFocusReplayDisposition.REJECTED,
        classifyWidgetFocusReceipt(400, rejection, recovered, "complete-front")?.toReplayDisposition())
    }
    assertTrue(isTerminalWidgetFocusTargetChange(409, """{"code":"FOCUS_TARGET_CHANGED"}"""))
    assertTrue(isTerminalWidgetFocusTargetChange(404, """{"code":"FOCUS_TARGET_NOT_FOUND"}"""))
    assertFalse(isTerminalWidgetFocusTargetChange(409, """{"code":"FOCUS_SESSION_CHANGED"}"""))
  }

  @Test
  fun `deterministic focus rejection is terminal while transport cancellation propagates`() = runBlocking {
    val sessionId = "00000000-0000-4000-8000-000000000391"
    val taskId = "00000000-0000-4000-8000-000000000392"
    var requestCount = 0
    withBoundStore("device-focus-terminal", 61, 14_061) { context, store, _, appWidgetId ->
      val ticket = store.beginAuthoritativeRefresh(appWidgetId).ticket
      assertNotNull(store.commitAuthoritativeRefresh(
        ticket,
        NanoflowWidgetAuthoritativeRefreshCommit(WidgetSummaryResponse(
          trustState = "verified",
          sourceState = "cloud-confirmed",
          focus = WidgetFocusSummary(active = true, valid = true, focusSessionId = sessionId),
        )),
      ))
      val rejected = NanoflowWidgetRepository(
        context = context,
        store = store,
        focusActionTransport = { _, _, _ ->
          requestCount += 1
          NanoflowWidgetRepository.HttpResponse(
            404,
            """{"code":"SECONDARY_TASK_NOT_FOUND","error":"target is gone"}""",
          )
        },
        summaryTransport = { _, _, _ -> error("summary transport must not run") },
      )
      assertFailsWith<WidgetFocusTargetChanged> {
        rejected.completeFrontFocusTask(
          appWidgetId = appWidgetId,
          taskId = taskId,
          operationId = "00000000-0000-4000-8000-000000000393",
          originBindingGeneration = 61,
          focusSessionId = sessionId,
        )
      }
      assertEquals(1, requestCount)

      val cancelled = NanoflowWidgetRepository(
        context = context,
        store = store,
        focusActionTransport = { _, _, _ -> throw CancellationException("worker stopped") },
        summaryTransport = { _, _, _ -> error("summary transport must not run") },
      )
      assertFailsWith<CancellationException> {
        cancelled.completeFrontFocusTask(
          appWidgetId = appWidgetId,
          taskId = taskId,
          operationId = "00000000-0000-4000-8000-000000000394",
          originBindingGeneration = 61,
          focusSessionId = sessionId,
        )
      }
      assertEquals(1, requestCount)
    }
  }

  @Test
  fun `processing event is taken over after process interruption with identity intact`() = runBlocking {
    val replayStore = NanoflowWidgetReplayStore(RuntimeEnvironment.getApplication())
    val event = event("event-restart", "operation-restart", "gate-action", 21, "device-restart", 8)
    replayStore.persist(event)
    val firstClaim = replayStore.claim(event, "runtime-before-restart")
    assertNotNull(firstClaim)
    assertTrue(replayStore.takeover(event.ownerDeviceId, event.bindingGeneration, "runtime-before-restart").isEmpty())

    val recovered = replayStore.takeover(event.ownerDeviceId, event.bindingGeneration, "runtime-after-restart").single()
    assertEquals("pending", recovered.status)
    assertEquals(event.operationId, recovered.operationId)
    assertEquals(event.entryId, recovered.entryId)
    assertEquals(1, recovered.attemptCount)
    assertEquals("runtime-after-restart", replayStore.claim(recovered, "runtime-after-restart")?.processingRuntimeId)
  }

  @Test
  fun `invalidating and empty bindings reject durable focus events`() = runBlocking {
    withBoundStore("device-binding-fence", 19, 14_015) { context, store, securePreferences, appWidgetId ->
      val oldEvent = focusHint(true, "session-old", 500, "event-old-binding", "device-binding-fence", 19)
      assertEquals(NanoflowWidgetFocusHintDecision.APPLIED, store.persistPendingFocusActiveHint(appWidgetId, oldEvent))

      context.widgetDataStore.edit { prefs ->
        prefs[stringPreferencesKey("binding.mirror.phase")] = NanoflowWidgetBindingMirrorPhase.INVALIDATING.name
        prefs[longPreferencesKey("binding.mirror.epoch")] = 51L
        prefs[stringPreferencesKey("binding.mirror.deviceId")] = "device-next-binding"
        prefs[intPreferencesKey("binding.mirror.generation")] = 20
      }
      assertEquals(
        NanoflowWidgetFocusHintDecision.IGNORED,
        store.persistPendingFocusActiveHint(appWidgetId, oldEvent.copy(revisionMicros = 501, eventId = "event-invalidating")),
      )
      val invalidatingReadBack = context.widgetDataStore.data.first()
      assertEquals(NanoflowWidgetBindingMirrorPhase.INVALIDATING.name, invalidatingReadBack[stringPreferencesKey("binding.mirror.phase")])
      assertEquals("event-old-binding", invalidatingReadBack[stringPreferencesKey("instance.$appWidgetId.pendingFocusEventId")])
      assertNull(NanoflowWidgetStore(context, securePreferences).readPendingFocusActiveHint(appWidgetId))

      securePreferences.edit()
        .putString("binding.deviceId", "device-next-binding")
        .putInt("binding.bindingGeneration", 20)
        .commit()
      val nextEvent = oldEvent.copy(
        revisionMicros = 502,
        eventId = "event-next-binding",
        deviceId = "device-next-binding",
        bindingGeneration = 20,
      )
      assertEquals(NanoflowWidgetFocusHintDecision.APPLIED, store.persistPendingFocusActiveHint(appWidgetId, nextEvent))
      val currentOwner = NanoflowWidgetStore(context, securePreferences).readPendingFocusActiveHint(appWidgetId)
      assertEquals("device-next-binding", currentOwner?.deviceId)
      assertEquals(20, currentOwner?.bindingGeneration)
      assertEquals("event-next-binding", context.widgetDataStore.data.first()[stringPreferencesKey("instance.$appWidgetId.pendingFocusEventId")])

      securePreferences.edit().clear().commit()
      context.widgetDataStore.edit { prefs ->
        prefs[stringPreferencesKey("binding.mirror.phase")] = NanoflowWidgetBindingMirrorPhase.EMPTY.name
        prefs[longPreferencesKey("binding.mirror.epoch")] = 52L
        prefs.remove(stringPreferencesKey("binding.mirror.deviceId"))
        prefs.remove(intPreferencesKey("binding.mirror.generation"))
      }
      assertEquals(
        NanoflowWidgetFocusHintDecision.IGNORED,
        store.persistPendingFocusActiveHint(appWidgetId, nextEvent.copy(revisionMicros = 503, eventId = "event-empty")),
      )
      val emptyReadBack = context.widgetDataStore.data.first()
      assertEquals(NanoflowWidgetBindingMirrorPhase.EMPTY.name, emptyReadBack[stringPreferencesKey("binding.mirror.phase")])
      assertEquals("event-next-binding", emptyReadBack[stringPreferencesKey("instance.$appWidgetId.pendingFocusEventId")])
      assertNull(store.readPendingFocusActiveHint(appWidgetId))
    }
  }


  @Test
  fun `navigation page and finished receipt commit together and retry is a no-op`() = runBlocking {
    val context: Context = RuntimeEnvironment.getApplication()
    val store = NanoflowWidgetStore(context)
    val replayStore = NanoflowWidgetReplayStore(context)
    val appWidgetId = 21
    val event = event("event-nav-atomic", "operation-nav-atomic", "gate-navigation", appWidgetId, "device-nav", 3, delta = 1)
      .copy(appWidgetInstanceId = "instance-nav-atomic")
    context.widgetDataStore.edit { it[instanceIdKey(appWidgetId)] = event.appWidgetInstanceId!! }
    store.persistGatePageIndex(appWidgetId, 1)
    store.persistGateSelectedEntryId(appWidgetId, "entry-b")
    replayStore.persist(event)
    val claimed = replayStore.claim(event, "runtime-nav")!!

    val committed = replayStore.applyGateNavigation(claimed, listOf("entry-a", "entry-b", "entry-c"), "runtime-nav")

    assertEquals(2, committed?.pageIndex)
    assertEquals("entry-c", store.readGateSelectedEntryId(appWidgetId))
    assertEquals(2, store.readGatePageIndex(appWidgetId))
    assertEquals("finished", replayStore.read().first { it.eventId == event.eventId }.status)
    assertNull(replayStore.applyGateNavigation(claimed, listOf("entry-a", "entry-b", "entry-c"), "runtime-nav"))
    assertEquals(2, store.readGatePageIndex(appWidgetId))
  }

  @Test
  fun `a queued navigation cannot move a replacement instance on the same host`() = runBlocking {
    val context: Context = RuntimeEnvironment.getApplication()
    val store = NanoflowWidgetStore(context)
    val replayStore = NanoflowWidgetReplayStore(context)
    val appWidgetId = 22
    val action = event("event-nav-replaced", "operation-nav-replaced", "gate-navigation", appWidgetId, "device-nav", 3, delta = 1)
      .copy(appWidgetInstanceId = "old-instance")
    store.persistGatePageIndex(appWidgetId, 0)
    store.persistGateSelectedEntryId(appWidgetId, "entry-a")
    replayStore.persist(action)
    val claimed = requireNotNull(replayStore.claim(action, "runtime-nav"))
    context.widgetDataStore.edit { it[instanceIdKey(appWidgetId)] = "new-instance" }

    replayStore.applyGateNavigation(claimed, listOf("entry-a", "entry-b"), "runtime-nav")

    assertEquals(0, store.readGatePageIndex(appWidgetId))
    assertEquals("entry-a", store.readGateSelectedEntryId(appWidgetId))
    val rejected = replayStore.read().single { it.eventId == action.eventId }
    assertEquals("rejected", rejected.status)
    assertEquals("old-instance", rejected.appWidgetInstanceId)
    assertNull(replayStore.claim(rejected, "runtime-nav"))
  }

  @Test
  fun `navigation on a reused instance id requires the current activation`() = runBlocking {
    val context: Context = RuntimeEnvironment.getApplication()
    val store = NanoflowWidgetStore(context)
    val replayStore = NanoflowWidgetReplayStore(context)
    val appWidgetId = 24
    val deviceId = UUID.randomUUID().toString()
    val instanceId = UUID.randomUUID().toString()
    val activation = UUID.randomUUID().toString()
    val ownerId = UUID.randomUUID().toString()
    val installationId = UUID.randomUUID().toString()
    val scope = NanoflowWidgetOwnerScope(installationId, deviceId, appWidgetId.toString())
    val state = NanoflowWidgetOwnerIdentityState(
      scope = scope,
      instances = listOf(NanoflowWidgetOwnerInstance(ownerId, instanceId, confirmed = true)),
      activeOwnerUserId = ownerId,
      activeInstanceId = instanceId,
      lastCommitted = NanoflowWidgetOwnerAttempt(
        activation, 1, 2, NanoflowWidgetOwnerStage.REGISTER_PENDING, ownerId, instanceId, activation,
      ),
    )
    context.widgetDataStore.edit {
      it[widgetInstallationIdKey] = installationId
      it[instanceIdKey(appWidgetId)] = instanceId
      it[ownerIdentityKey(appWidgetId)] = NanoflowWidgetOwnerIdentity.encode(state)
    }
    assertEquals(WidgetReplayIdentity(instanceId, activation), store.readWidgetReplayIdentity(appWidgetId, deviceId))
    val staleActivations = listOf(null, UUID.randomUUID().toString())
    for ((index, staleActivation) in staleActivations.withIndex()) {
      val action = event("old-nav-$index", "old-nav-operation-$index", "gate-navigation", appWidgetId, deviceId, 3, delta = 1)
        .copy(appWidgetInstanceId = instanceId, appWidgetActivationId = staleActivation)
      replayStore.persist(action)
      val claimed = requireNotNull(replayStore.claim(action, "runtime-nav"))
      assertNull(replayStore.applyGateNavigation(claimed, null, "runtime-nav")?.pageIndex)
      val rejected = replayStore.read().single { it.eventId == action.eventId }
      assertEquals("rejected", rejected.status)
      assertEquals(staleActivation, rejected.appWidgetActivationId)
      assertEquals(0, store.readGatePageIndex(appWidgetId))
    }
    val action = event("new-nav", "new-nav-operation", "gate-navigation", appWidgetId, deviceId, 3, delta = 1)
      .copy(appWidgetInstanceId = instanceId, appWidgetActivationId = activation)
    replayStore.persist(action)
    val claimed = requireNotNull(replayStore.claim(action, "runtime-nav"))
    assertEquals(1, replayStore.applyGateNavigation(claimed, listOf("entry-a", "entry-b"), "runtime-nav")?.pageIndex)
    assertEquals("entry-b", store.readGateSelectedEntryId(appWidgetId))
  }

  @Test
  fun `retry preserves prior failure evidence until a new terminal result`() = runBlocking {
    val replayStore = NanoflowWidgetReplayStore(RuntimeEnvironment.getApplication())
    val event = event("event-retry-evidence", "operation-retry-evidence", "gate-action", 23, "device-retry", 9)
    replayStore.persist(event)
    val claimed = replayStore.claim(event, "runtime-first")!!
    replayStore.update(claimed.eventId, "failed", "transport outcome unknown", "runtime-first")

    val retry = replayStore.takeover(event.ownerDeviceId, event.bindingGeneration, "runtime-retry").single()
    val retryClaim = replayStore.claim(retry, "runtime-retry")

    assertEquals("transport outcome unknown", retryClaim?.lastError)
    assertEquals(2, retryClaim?.attemptCount)
  }

  @Test
  fun `takeover preserves append order when device clock timestamps go backwards`() = runBlocking {
    val replayStore = NanoflowWidgetReplayStore(RuntimeEnvironment.getApplication())
    val first = event("event-order-first", "operation-order-first", "gate-action", 24, "device-order", 10)
      .copy(createdAtMs = 200L)
    val second = event("event-order-second", "operation-order-second", "gate-navigation", 24, "device-order", 10)
      .copy(createdAtMs = 100L)
    replayStore.persist(first)
    replayStore.persist(second)

    val recovered = replayStore.takeover("device-order", 10, "runtime-order")

    assertEquals(listOf(first.eventId, second.eventId), recovered.map { it.eventId })
  }

  @Test
  fun `foreign device and binding generation cannot take over pending replay`() = runBlocking {
    val context: Context = RuntimeEnvironment.getApplication()
    val replayStore = NanoflowWidgetReplayStore(context)
    val event = event("event-foreign", "operation-foreign", "gate-action", 22, "device-a", 4)
    replayStore.persist(event)

    assertTrue(replayStore.takeover("device-b", 4, "runtime-b").isEmpty())
    assertTrue(replayStore.takeover("device-a", 5, "runtime-a").isEmpty())
    assertEquals("pending", replayStore.read().first { it.eventId == event.eventId }.status)
  }

  @Test
  fun `focus replay bypasses legacy backoff while current duplicate enqueue keeps one item`() {
    val context = RuntimeEnvironment.getApplication()
    val configuration = Configuration.Builder()
      .setExecutor { }
      .setTaskExecutor(SynchronousExecutor())
      .build()
    WorkManagerTestInitHelper.initializeTestWorkManager(context, configuration)
    try {
      val legacy = OneTimeWorkRequestBuilder<NanoflowWidgetFocusReplayWorker>()
        .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 10, TimeUnit.SECONDS)
        .build()
      WorkManager.getInstance(context)
        .enqueueUniqueWork("nanoflow-focus-focus-network-owner-4", ExistingWorkPolicy.KEEP, legacy)
        .result.get(5, TimeUnit.SECONDS)

      repeat(2) {
        NanoflowWidgetFocusReplayWorker.schedule(context, "focus-network-owner", 4)
          .result.get(5, TimeUnit.SECONDS)
        NanoflowWidgetFocusReplayWorker.scheduleRecoveryWake(context, "focus-network-owner", 4, "operation-network")
          .result.get(5, TimeUnit.SECONDS)
      }
      val work = WorkManager.getInstance(context)
        .getWorkInfosForUniqueWork(NanoflowWidgetFocusReplayWorker.uniqueWorkName("focus-network-owner", 4))
        .get(5, TimeUnit.SECONDS)
        .single()
      assertTrue(work.id != legacy.id)
      assertEquals(NetworkType.CONNECTED, work.constraints.requiredNetworkType)
      assertTrue(work.state == WorkInfo.State.ENQUEUED || work.state == WorkInfo.State.RUNNING)
      val recovery = WorkManager.getInstance(context)
        .getWorkInfosForUniqueWork("${NanoflowWidgetFocusReplayWorker.uniqueWorkName("focus-network-owner", 4)}-recovery-operation-network")
        .get(5, TimeUnit.SECONDS).single()
      assertTrue(work.id != recovery.id)
      assertEquals(NetworkType.CONNECTED, recovery.constraints.requiredNetworkType)
      assertEquals(30_000L, recovery.initialDelayMillis)
    } finally {
      WorkManagerTestInitHelper.closeWorkDatabase()
    }
  }

  @Test
  fun `failed focus replay is re-enqueued only for the current owner and binding generation`() = runBlocking {
    val context = RuntimeEnvironment.getApplication()
    val configuration = Configuration.Builder()
      .setExecutor { }
      .setTaskExecutor(SynchronousExecutor())
      .build()
    WorkManagerTestInitHelper.initializeTestWorkManager(context, configuration)
    try {
      withBoundStore("device-focus-reschedule", 21, 14_021) { storeContext, store, _, appWidgetId ->
        NanoflowWidgetFocusReplayWorker.storeFactoryForTest = { store }
        val instanceId = requireNotNull(store.readInstanceId(appWidgetId))
        val current = focusActionEvent(
          eventId = "focus-current-owner",
          operationId = "operation-current-owner",
          appWidgetId = appWidgetId,
          focusAction = NanoflowWidgetActionFactory.FOCUS_ACTION_COMPLETE,
          taskId = "task-current",
          waitMinutes = 1,
          ownerDeviceId = "device-focus-reschedule",
          bindingGeneration = 21,
          appWidgetInstanceId = instanceId,
        ).copy(status = "failed")
        val stale = current.copy(
          eventId = "focus-stale-generation",
          operationId = "operation-stale-generation",
          bindingGeneration = 20,
          status = "failed",
        )
        val replayStore = NanoflowWidgetReplayStore(storeContext)
        val second = current.copy(eventId = "focus-current-second", operationId = "operation-current-second")
        replayStore.persist(stale)
        replayStore.persist(current)

        NanoflowWidgetFocusReplayWorker.reschedulePending(storeContext)
        replayStore.persist(second)
        NanoflowWidgetFocusReplayWorker.reschedulePending(storeContext)

        val currentWork = WorkManager.getInstance(context)
          .getWorkInfosForUniqueWork(
            NanoflowWidgetFocusReplayWorker.uniqueWorkName("device-focus-reschedule", 21),
          )
          .get(5, TimeUnit.SECONDS)
        val staleWork = WorkManager.getInstance(context)
          .getWorkInfosForUniqueWork(
            NanoflowWidgetFocusReplayWorker.uniqueWorkName("device-focus-reschedule", 20),
          )
          .get(5, TimeUnit.SECONDS)
        assertEquals(1, currentWork.size)
        assertTrue(currentWork.single().state == WorkInfo.State.ENQUEUED || currentWork.single().state == WorkInfo.State.RUNNING)
        assertTrue(staleWork.isEmpty())
        fun recoveryWork(generation: Int, operationId: String) = WorkManager.getInstance(context).getWorkInfosForUniqueWork(
          "${NanoflowWidgetFocusReplayWorker.uniqueWorkName("device-focus-reschedule", generation)}-recovery-$operationId",
        ).get(5, TimeUnit.SECONDS)
        val recovery = recoveryWork(21, current.operationId).single()
        val secondRecovery = recoveryWork(21, second.operationId).single()
        assertTrue(recovery.id != secondRecovery.id)
        assertEquals(NetworkType.CONNECTED, recovery.constraints.requiredNetworkType)
        assertEquals(30_000L, recovery.initialDelayMillis)
        assertTrue(recoveryWork(20, stale.operationId).isEmpty())
        NanoflowWidgetFocusReplayWorker.reschedulePending(storeContext)
        assertEquals(recovery.id, recoveryWork(21, current.operationId).single().id)
        assertEquals(secondRecovery.id, recoveryWork(21, second.operationId).single().id)
        NanoflowWidgetFocusReplayWorker.storeFactoryForTest = null
      }
    } finally {
      NanoflowWidgetFocusReplayWorker.storeFactoryForTest = null
      WorkManagerTestInitHelper.closeWorkDatabase()
    }
  }

  @Test
  fun `recovery wake checks its own unsettled operation before draining the current journal`() = runBlocking {
    withBoundStore("device-scoped-recovery", 23, 14_023) { context, store, _, appWidgetId ->
      val pending = focusActionEvent(
        eventId = "focus-scoped-pending",
        operationId = "operation-scoped-pending",
        appWidgetId = appWidgetId,
        focusAction = NanoflowWidgetActionFactory.FOCUS_ACTION_COMPLETE,
        taskId = "task-scoped-recovery",
        waitMinutes = 1,
        ownerDeviceId = "device-scoped-recovery",
        bindingGeneration = 23,
        appWidgetInstanceId = requireNotNull(store.readInstanceId(appWidgetId)),
      )
      val finished = pending.copy(
        eventId = "focus-scoped-finished", operationId = "operation-scoped-finished", status = "finished",
      )
      val replayStore = NanoflowWidgetReplayStore(context)
      replayStore.persist(finished)
      replayStore.persist(pending)
      var batchRuns = 0
      NanoflowWidgetFocusReplayWorker.storeFactoryForTest = { store }
      NanoflowWidgetFocusReplayWorker.batchRunnerForTest = { _, _, _ ->
        batchRuns += 1
        NanoflowWidgetFocusReplayBatchResult(retryRequired = false, remaining = false)
      }

      suspend fun runRecovery(operationId: String?, generation: Int = 23): ListenableWorker.Result =
        TestListenableWorkerBuilder<NanoflowWidgetFocusReplayWorker>(context)
          .setInputData(
            workDataOf(
              "ownerDeviceId" to "device-scoped-recovery",
              "bindingGeneration" to generation,
              "recoveryWake" to true,
              "recoveryOperationId" to operationId,
            ),
          )
          .build()
          .doWork()

      try {
        assertTrue(runRecovery(finished.operationId) is ListenableWorker.Result.Success)
        assertTrue(runRecovery(pending.operationId, generation = 22) is ListenableWorker.Result.Success)
        assertEquals(0, batchRuns)

        assertTrue(runRecovery(pending.operationId) is ListenableWorker.Result.Success)
        assertTrue(runRecovery(null) is ListenableWorker.Result.Success)
        assertEquals(2, batchRuns)
      } finally {
        NanoflowWidgetFocusReplayWorker.storeFactoryForTest = null
        NanoflowWidgetFocusReplayWorker.batchRunnerForTest = null
      }
    }
  }

  @Test
  fun `operation scoped recovery retries when backlog leaves its own operation pending`() = runBlocking {
    withBoundStore("device-scoped-backlog", 24, 14_024) { context, store, _, appWidgetId ->
      val instanceId = requireNotNull(store.readInstanceId(appWidgetId))
      fun backlogEvent(eventId: String, operationId: String, taskId: String) = focusActionEvent(
        eventId = eventId,
        operationId = operationId,
        appWidgetId = appWidgetId,
        focusAction = NanoflowWidgetActionFactory.FOCUS_ACTION_COMPLETE,
        taskId = taskId,
        waitMinutes = 1,
        ownerDeviceId = "device-scoped-backlog",
        bindingGeneration = 24,
        appWidgetInstanceId = instanceId,
      )
      val first = backlogEvent("focus-backlog-first", "operation-backlog-first", "task-backlog-first")
      val second = backlogEvent("focus-backlog-second", "operation-backlog-second", "task-backlog-second")
      val replayStore = NanoflowWidgetReplayStore(context)
      replayStore.persist(first)
      replayStore.persist(second)
      var continuationCalls = 0
      NanoflowWidgetFocusReplayWorker.storeFactoryForTest = { store }
      NanoflowWidgetFocusReplayWorker.continuationEnqueuerForTest = { _, _, _ -> continuationCalls += 1 }
      NanoflowWidgetFocusReplayWorker.batchRunnerForTest = { _, _, _ ->
        requireNotNull(replayStore.claim(first, "runtime-backlog-first"))
        requireNotNull(replayStore.update(first.eventId, "finished", runtimeId = "runtime-backlog-first"))
        NanoflowWidgetFocusReplayBatchResult(retryRequired = false, remaining = true)
      }
      try {
        val result = TestListenableWorkerBuilder<NanoflowWidgetFocusReplayWorker>(context)
          .setInputData(
            workDataOf(
              "ownerDeviceId" to "device-scoped-backlog",
              "bindingGeneration" to 24,
              "recoveryWake" to true,
              "recoveryOperationId" to second.operationId,
            ),
          )
          .build()
          .doWork()

        assertTrue(result is ListenableWorker.Result.Retry)
        assertEquals(1, continuationCalls)
        val events = replayStore.read()
        assertEquals("finished", events.single { it.eventId == first.eventId }.status)
        assertEquals("pending", events.single { it.eventId == second.eventId }.status)
      } finally {
        NanoflowWidgetFocusReplayWorker.storeFactoryForTest = null
        NanoflowWidgetFocusReplayWorker.continuationEnqueuerForTest = null
        NanoflowWidgetFocusReplayWorker.batchRunnerForTest = null
      }
    }
  }

  @Test
  fun `focus replay takeover preserves operation identity and refuses foreign or stale bindings`() = runBlocking {
    val replayStore = NanoflowWidgetReplayStore(RuntimeEnvironment.getApplication())
    val event = focusActionEvent(
      eventId = "focus-identity-isolated",
      operationId = "operation-focus-isolated",
      appWidgetId = 14_022,
      focusAction = NanoflowWidgetActionFactory.FOCUS_ACTION_WAIT_PRESET,
      taskId = "task-focus-isolated",
      waitMinutes = 10,
      ownerDeviceId = "device-focus-isolated",
      bindingGeneration = 7,
    )
    replayStore.persist(event)

    assertTrue(replayStore.takeover("device-other", 7, "runtime-focus").isEmpty())
    assertTrue(replayStore.takeover("device-focus-isolated", 6, "runtime-focus").isEmpty())
    val recovered = replayStore.takeover("device-focus-isolated", 7, "runtime-focus").single()
    assertEquals(event.operationId, recovered.operationId)
    assertEquals(event.taskId, recovered.taskId)
    assertEquals(event.waitMinutes, recovered.waitMinutes)
    val claimed = replayStore.claim(recovered, "runtime-focus")!!
    assertNull(replayStore.claim(claimed, "runtime-focus"))
    replayStore.update(claimed.eventId, "finished", runtimeId = "runtime-focus")
    assertTrue(replayStore.takeover("device-focus-isolated", 7, "runtime-focus").isEmpty())
  }

  @Test
  fun `worker takeover settles a stored receipt without submitting the Focus action again`() = runBlocking {
    verifyWorkerReceiptRecovery(receiptAlreadyExists = true)
  }

  @Test
  fun `worker takeover resubmits the same Focus operation once after a receipt miss`() = runBlocking {
    verifyWorkerReceiptRecovery(receiptAlreadyExists = false)
  }

  private suspend fun verifyWorkerReceiptRecovery(receiptAlreadyExists: Boolean) = coroutineScope {
    val scenario = if (receiptAlreadyExists) "existing" else "missing"
    val deviceId = "device-worker-receipt-$scenario"
    val generation = if (receiptAlreadyExists) 37 else 38
    val focusSessionId = if (receiptAlreadyExists) {
      "00000000-0000-4000-8000-000000000381"
    } else {
      "00000000-0000-4000-8000-000000000384"
    }
    val operationId = "00000000-0000-4000-8000-000000000382"
    val taskId = "00000000-0000-4000-8000-000000000383"
    withBoundStore(deviceId, generation, 14_000 + generation) { context, store, _, appWidgetId ->
      WorkManagerTestInitHelper.initializeTestWorkManager(
        context,
        Configuration.Builder().setExecutor { }.setTaskExecutor(SynchronousExecutor()).build(),
        WorkManagerTestInitHelper.ExecutorsMode.PRESERVE_EXECUTORS,
      )
      val releaseReceipt = CompletableDeferred<Unit>()
      val receiptEntered = CompletableDeferred<Unit>()
      val requests = mutableListOf<WidgetFocusPromoteRequestPayload>()
      val summary = WidgetSummaryResponse(
        trustState = "verified",
        sourceState = "cloud-confirmed",
        summaryVersion = "synthetic-version",
        focus = WidgetFocusSummary(active = true, valid = true, focusSessionId = focusSessionId),
      )
      val ticket = store.beginAuthoritativeRefresh(appWidgetId).ticket
      assertNotNull(store.commitAuthoritativeRefresh(ticket, NanoflowWidgetAuthoritativeRefreshCommit(summary)))
      assertTrue(store.isFocusActionScopeCurrent(appWidgetId, focusSessionId))
      val event = focusActionEvent(
        eventId = "focus-worker-receipt",
        operationId = operationId,
        appWidgetId = appWidgetId,
        focusAction = NanoflowWidgetActionFactory.FOCUS_ACTION_COMPLETE,
        taskId = taskId,
        waitMinutes = 1,
        ownerDeviceId = deviceId,
        bindingGeneration = generation,
        appWidgetInstanceId = requireNotNull(store.readInstanceId(appWidgetId)),
      ).copy(focusSessionId = focusSessionId)
      val journal = NanoflowWidgetReplayStore(context)
      journal.persist(event)
      assertEquals(1, assertNotNull(journal.claim(event, "exited-widget-runtime")).attemptCount)

      val repository = NanoflowWidgetRepository(
        context = context,
        store = store,
        focusActionTransport = { url, bearer, body ->
          assertTrue(url.endsWith("/functions/v1/widget-focus-action"))
          assertEquals("widget-token-$deviceId", bearer)
          val request = Json.decodeFromString(WidgetFocusPromoteRequestPayload.serializer(), body)
          requests += request
          when (request.action) {
            "inspect-receipt" -> {
              receiptEntered.complete(Unit)
              releaseReceipt.await()
              if (receiptAlreadyExists) {
                NanoflowWidgetRepository.HttpResponse(
                  200,
                  """{"operationId":"$operationId","taskId":"$taskId","action":"complete-front","receiptOnly":true,"ok":true}""",
                )
              } else {
                NanoflowWidgetRepository.HttpResponse(
                  404,
                  """{"operationId":"$operationId","receiptOnly":true,"code":"RECEIPT_NOT_FOUND"}""",
                )
              }
            }
            "complete-front" -> NanoflowWidgetRepository.HttpResponse(
              200,
              """{"ok":true,"operationId":"$operationId","action":"complete-front","taskId":"$taskId"}""",
            )
            else -> error("Unexpected Focus action: ${request.action}")
          }
        },
        summaryTransport = { _, _, _ ->
          NanoflowWidgetRepository.HttpResponse(200, Json.encodeToString(summary))
        },
      )
      fun buildWorker(recoveryWake: Boolean) =
        TestListenableWorkerBuilder<NanoflowWidgetFocusReplayWorker>(context).setInputData(
          workDataOf(
            "ownerDeviceId" to deviceId,
            "bindingGeneration" to generation,
            "recoveryWake" to recoveryWake,
            "recoveryOperationId" to operationId.takeIf { recoveryWake },
          ),
        ).build()

      NanoflowWidgetFocusReplayWorker.storeFactoryForTest = { store }
      NanoflowWidgetDurableReplayCoordinator.storeFactoryForTest = { store }
      NanoflowWidgetRepository.focusRepositoryFactoryForTest = { repository }
      try {
        coroutineScope {
          val recovery = async { buildWorker(recoveryWake = true).doWork() }
          try {
            withTimeout(5_000) {
              select<Unit> {
                receiptEntered.onAwait { }
                recovery.onAwait { result -> error("Recovery ended before querying the receipt: $result") }
              }
            }
            assertTrue(buildWorker(recoveryWake = false).doWork() is ListenableWorker.Result.Retry)
          } finally {
            releaseReceipt.complete(Unit)
          }
          assertTrue(recovery.await() is ListenableWorker.Result.Success)
        }
        assertTrue(buildWorker(recoveryWake = false).doWork() is ListenableWorker.Result.Success)

        val expectedActions = if (receiptAlreadyExists) listOf("inspect-receipt") else listOf("inspect-receipt", "complete-front")
        assertEquals(expectedActions, requests.map { it.action })
        if (receiptAlreadyExists) {
          val refreshWork = WorkManager.getInstance(context)
            .getWorkInfosForUniqueWork("nanoflow-widget-refresh-focus-$focusSessionId").get(5, TimeUnit.SECONDS)
          assertEquals(1, refreshWork.size)
        }
        assertEquals("complete-front", requests.first().receiptAction)
        assertTrue(requests.all {
          it.operationId == operationId && it.originBindingGeneration == generation &&
            it.focusSessionId == focusSessionId && it.taskId == taskId
        })
        val finished = journal.read().single { it.eventId == event.eventId }
        assertEquals("finished", finished.status)
        assertEquals(operationId, finished.operationId)
        assertEquals(2, finished.attemptCount)
      } finally {
        NanoflowWidgetRepository.focusRepositoryFactoryForTest = null
        NanoflowWidgetDurableReplayCoordinator.storeFactoryForTest = null
        NanoflowWidgetFocusReplayWorker.storeFactoryForTest = null
        WorkManagerTestInitHelper.closeWorkDatabase()
      }
    }
  }

  private suspend fun withBoundStore(
    deviceId: String,
    generation: Int,
    appWidgetId: Int,
    run: suspend (Context, NanoflowWidgetStore, SharedPreferences, Int) -> Unit,
  ) {
    val context: Context = RuntimeEnvironment.getApplication()
    val securePreferences = context.getSharedPreferences("durable-replay-$deviceId", Context.MODE_PRIVATE)
    context.widgetDataStore.edit { it.clear() }
    securePreferences.edit().clear().commit()
    val store = NanoflowWidgetStore(context, securePreferences)
    store.seedWidgetBinding(
      WidgetBootstrapPayload(
        widgetToken = "widget-token-$deviceId",
        installationId = "installation-$deviceId",
        deviceId = deviceId,
        supabaseUrl = testWidgetSupabaseUrl(),
        bindingGeneration = generation,
        expiresAt = "2035-01-01T00:00:00Z",
        bootstrapNonce = "nonce-$deviceId",
        instanceId = "instance-$deviceId",
        hostInstanceId = appWidgetId.toString(),
      ),
      acceptedPushToken = null,
    )
    try {
      run(context, store, securePreferences, appWidgetId)
    } finally {
      store.clearBindingState()
      context.widgetDataStore.edit { it.clear() }
      securePreferences.edit().clear().commit()
    }
  }

  private fun focusHint(
    active: Boolean,
    sessionId: String,
    revisionMicros: Long,
    eventId: String,
    deviceId: String,
    bindingGeneration: Int,
  ) = NanoflowWidgetFocusHint(active, sessionId, revisionMicros, eventId, deviceId, bindingGeneration)

  private fun event(
    eventId: String,
    operationId: String,
    kind: String,
    appWidgetId: Int,
    ownerDeviceId: String,
    bindingGeneration: Int,
    delta: Int = 0,
  ) = NanoflowWidgetReplayEvent(
    eventId = eventId,
    operationId = operationId,
    kind = kind,
    appWidgetId = appWidgetId,
    delta = delta,
    gateAction = if (kind == "gate-action") NanoflowWidgetActionFactory.GATE_ACTION_READ else null,
    entryId = if (kind == "gate-action") "entry-$appWidgetId" else null,
    ownerDeviceId = ownerDeviceId,
    bindingGeneration = bindingGeneration,
    createdAtMs = System.currentTimeMillis(),
    updatedAtMs = System.currentTimeMillis(),
  )
  private fun focusActionEvent(
    eventId: String,
    operationId: String,
    appWidgetId: Int,
    focusAction: String,
    taskId: String?,
    waitMinutes: Int,
    ownerDeviceId: String,
    bindingGeneration: Int,
    targetIndex: Int? = null,
    appWidgetInstanceId: String? = null,
  ) = NanoflowWidgetReplayEvent(
    eventId = eventId,
    operationId = operationId,
    kind = "focus-action",
    appWidgetId = appWidgetId,
    focusAction = focusAction,
    taskId = taskId,
    waitMinutes = waitMinutes,
    targetIndex = targetIndex,
    appWidgetInstanceId = appWidgetInstanceId,
    ownerDeviceId = ownerDeviceId,
    bindingGeneration = bindingGeneration,
    createdAtMs = System.currentTimeMillis(),
    updatedAtMs = System.currentTimeMillis(),
  )

  @Test
  fun `focus validation rejects missing task and target index`() {
    assertFalse(isValidFocusReplayAction(NanoflowWidgetActionFactory.FOCUS_ACTION_COMPLETE, null, null))
    assertTrue(isValidFocusReplayAction(NanoflowWidgetActionFactory.FOCUS_ACTION_COMPLETE, "task", null))
    assertFalse(isValidFocusReplayAction(NanoflowWidgetActionFactory.FOCUS_ACTION_WAIT_PRESET, "", null))
    assertTrue(isValidFocusReplayAction(NanoflowWidgetActionFactory.FOCUS_ACTION_WAIT_PRESET, "task", null))
    assertFalse(isValidFocusReplayAction("promote-secondary", "task", null))
    assertFalse(isValidFocusReplayAction("promote-secondary", null, 0))
    assertTrue(isValidFocusReplayAction("promote-secondary", "task", 0))
    assertTrue(isValidFocusReplayAction(NanoflowWidgetActionFactory.FOCUS_ACTION_WAIT, null, null))
  }

  @Test
  fun `needs review evidence is archived and does not consume action capacity`() = runBlocking {
    val context = RuntimeEnvironment.getApplication()
    context.widgetDataStore.edit { it.clear() }
    val replayStore = NanoflowWidgetReplayStore(context)
    repeat(64) { index ->
      replayStore.persist(
        focusActionEvent(
          eventId = "needs-review-$index",
          operationId = "operation-needs-review-$index",
          appWidgetId = 14_100 + index,
          focusAction = NanoflowWidgetActionFactory.FOCUS_ACTION_COMPLETE,
          taskId = "task-needs-review-$index",
          waitMinutes = 1,
          ownerDeviceId = "device-needs-review",
          bindingGeneration = 41,
          appWidgetInstanceId = "instance-needs-review-$index",
        ).copy(status = "needs-review"),
      )
    }

    val newAction = focusActionEvent(
      eventId = "needs-review-new-action",
      operationId = "operation-needs-review-new-action",
      appWidgetId = 14_500,
      focusAction = NanoflowWidgetActionFactory.FOCUS_ACTION_COMPLETE,
      taskId = "task-needs-review-new-action",
      waitMinutes = 1,
      ownerDeviceId = "device-needs-review",
      bindingGeneration = 41,
      appWidgetInstanceId = "instance-needs-review-new-action",
    )
    replayStore.persist(newAction)

    assertEquals("pending", replayStore.read().single { it.eventId == newAction.eventId }.status)
    assertEquals(64, replayStore.readArchive().size)
  }

  @Test
  fun `active replay capacity failure is typed and preserves existing actions`() = runBlocking {
    val context = RuntimeEnvironment.getApplication()
    context.widgetDataStore.edit { it.clear() }
    val replayStore = NanoflowWidgetReplayStore(context)
    repeat(64) { index ->
      replayStore.persist(
        focusActionEvent(
          eventId = "active-$index",
          operationId = "operation-active-$index",
          appWidgetId = 14_600 + index,
          focusAction = NanoflowWidgetActionFactory.FOCUS_ACTION_COMPLETE,
          taskId = "task-active-$index",
          waitMinutes = 1,
          ownerDeviceId = "device-capacity",
          bindingGeneration = 42,
          appWidgetInstanceId = "instance-active-$index",
        ),
      )
    }

    val failure = runCatching {
      replayStore.persist(
        focusActionEvent(
          eventId = "active-overflow",
          operationId = "operation-active-overflow",
          appWidgetId = 14_700,
          focusAction = NanoflowWidgetActionFactory.FOCUS_ACTION_COMPLETE,
          taskId = "task-active-overflow",
          waitMinutes = 1,
          ownerDeviceId = "device-capacity",
          bindingGeneration = 42,
          appWidgetInstanceId = "instance-active-overflow",
        ),
      )
    }.exceptionOrNull()

    assertTrue(failure is NanoflowWidgetReplayCapacityExceededException)
    assertEquals(64, replayStore.read().count { it.status == "pending" })
  }

  @Test
  fun `focus incarnation fence requires exact widget instance`() {
    val event = event("event", "operation", "focus-action", 10, "device", 1)
    val identity = WidgetReplayIdentity("instance")
    assertFalse(identity.matches(event))
    assertFalse(identity.matches(event.copy(appWidgetInstanceId = "old")))
    assertTrue(identity.matches(event.copy(appWidgetInstanceId = "instance")))
  }

  @Test
  fun `a queued Focus action from another widget installation never reaches dispatch`() = runBlocking {
    withBoundStore("device-focus-installation", 64, 14_064) { context, store, _, appWidgetId ->
      val event = focusActionEvent(
        eventId = "focus-old-installation",
        operationId = "operation-old-installation",
        appWidgetId = appWidgetId,
        focusAction = NanoflowWidgetActionFactory.FOCUS_ACTION_COMPLETE,
        taskId = "focus-target",
        waitMinutes = 1,
        ownerDeviceId = "device-focus-installation",
        bindingGeneration = 64,
        appWidgetInstanceId = requireNotNull(store.readInstanceId(appWidgetId)),
      ).copy(appWidgetActivationId = UUID.randomUUID().toString())
      store.persistDurableReplayEvent(event)
      var dispatches = 0
      NanoflowWidgetDurableReplayCoordinator.storeFactoryForTest = { store }
      NanoflowWidgetDurableReplayCoordinator.focusReplayHookForTest = { dispatches += 1 }
      try {
        assertFalse(NanoflowWidgetDurableReplayCoordinator.recoverFocusAction(context, event.eventId))
        assertEquals(0, dispatches)
        val rejected = store.readDurableReplayEvents().single { it.eventId == event.eventId }
        assertEquals("rejected", rejected.status)
        assertEquals(event.appWidgetActivationId, rejected.appWidgetActivationId)
      } finally {
        NanoflowWidgetDurableReplayCoordinator.focusReplayHookForTest = null
        NanoflowWidgetDurableReplayCoordinator.storeFactoryForTest = null
      }
    }
  }

  @Test
  fun `focus replay failure after claim becomes retryable failed evidence`() = runBlocking {
    withBoundStore("device-focus-failure", 31, 14_031) { context, store, _, appWidgetId ->
      val instanceId = requireNotNull(store.readInstanceId(appWidgetId))
      val event = focusActionEvent(
        eventId = "focus-claim-failure",
        operationId = "operation-focus-claim-failure",
        appWidgetId = appWidgetId,
        focusAction = NanoflowWidgetActionFactory.FOCUS_ACTION_COMPLETE,
        taskId = "task-focus-claim-failure",
        waitMinutes = 1,
        ownerDeviceId = "device-focus-failure",
        bindingGeneration = 31,
        appWidgetInstanceId = instanceId,
      )
      NanoflowWidgetReplayStore(context).persist(event)
      NanoflowWidgetDurableReplayCoordinator.storeFactoryForTest = { store }
      NanoflowWidgetDurableReplayCoordinator.focusReplayHookForTest = {
        error("synthetic focus replay failure after claim")
      }
      try {
        val result = runCatching {
          NanoflowWidgetDurableReplayCoordinator.recoverFocusAction(context, event.eventId)
        }
        assertTrue(result.isFailure)
      } finally {
        NanoflowWidgetDurableReplayCoordinator.focusReplayHookForTest = null
        NanoflowWidgetDurableReplayCoordinator.storeFactoryForTest = null
      }
      val replayed = NanoflowWidgetReplayStore(context).read().single { it.eventId == event.eventId }
      assertEquals("failed", replayed.status)
      val retried = NanoflowWidgetReplayStore(context)
        .takeover(event.ownerDeviceId, event.bindingGeneration, "runtime-after-failure")
        .single()
      assertEquals(event.eventId, retried.eventId)
    }
  }

  @Test
  fun `focus replay batch budget stops by count or monotonic deadline`() {
    assertTrue(focusReplayBatchCanContinue(0, 100L, 100L))
    assertTrue(focusReplayBatchCanContinue(7, 100L, 100L + 24_999L))
    assertFalse(focusReplayBatchCanContinue(8, 100L, 100L))
    assertFalse(focusReplayBatchCanContinue(1, 100L, 100L + 25_000L))
  }

  @Test
  fun `focus continuation appends to the active unique work chain`() {
    val context = RuntimeEnvironment.getApplication()
    val configuration = Configuration.Builder()
      .setExecutor { }
      .setTaskExecutor(SynchronousExecutor())
      .build()
    WorkManagerTestInitHelper.initializeTestWorkManager(context, configuration)
    try {
      val owner = "device-continuation"
      val generation = 77
      NanoflowWidgetFocusReplayWorker.schedule(context, owner, generation)
      NanoflowWidgetFocusReplayWorker.scheduleContinuation(context, owner, generation)
      val work = WorkManager.getInstance(context)
        .getWorkInfosForUniqueWork(NanoflowWidgetFocusReplayWorker.uniqueWorkName(owner, generation))
        .get(5, TimeUnit.SECONDS)
      assertTrue(work.size >= 2, "APPEND_OR_REPLACE must leave a continuation behind the active worker")
    } finally {
      WorkManagerTestInitHelper.closeWorkDatabase()
    }
  }

  @Test
  fun `late old worker cannot retire current owner replay events`() = runBlocking {
    withBoundStore("device-current-owner", 31, 14_031) { context, store, _, appWidgetId ->
      val instanceId = requireNotNull(store.readInstanceId(appWidgetId))
      val old = focusActionEvent(
        eventId = "foreign-before-current",
        operationId = "operation-foreign-before-current",
        appWidgetId = appWidgetId,
        focusAction = NanoflowWidgetActionFactory.FOCUS_ACTION_COMPLETE,
        taskId = "task-foreign",
        waitMinutes = 1,
        ownerDeviceId = "device-old-owner",
        bindingGeneration = 30,
        appWidgetInstanceId = "old-instance",
      )
      val current = focusActionEvent(
        eventId = "current-owner",
        operationId = "operation-current-owner",
        appWidgetId = appWidgetId,
        focusAction = NanoflowWidgetActionFactory.FOCUS_ACTION_COMPLETE,
        taskId = "task-current",
        waitMinutes = 1,
        ownerDeviceId = "device-current-owner",
        bindingGeneration = 31,
        appWidgetInstanceId = instanceId,
      )
      val replayStore = NanoflowWidgetReplayStore(context)
      replayStore.persist(old)
      replayStore.persist(current)

      assertEquals(0, store.retireInactiveReplayEvents("device-old-owner", 30))
      assertEquals("pending", replayStore.readLive().single { it.eventId == current.eventId }.status)
      assertEquals(0, store.retireInactiveReplayEvents("device-current-owner", 31))
      assertEquals("pending", replayStore.readLive().single { it.eventId == current.eventId }.status)
    }
  }

  @Test
  fun `foreign owner active events are retired before current capacity check`() = runBlocking {
    val context: Context = RuntimeEnvironment.getApplication()
    context.widgetDataStore.edit { it.clear() }
    try {
      val replayStore = NanoflowWidgetReplayStore(context)
      repeat(64) { index ->
        replayStore.persist(
          focusActionEvent(
            eventId = "foreign-capacity-$index",
            operationId = "operation-foreign-capacity-$index",
            appWidgetId = 15_000 + index,
            focusAction = NanoflowWidgetActionFactory.FOCUS_ACTION_COMPLETE,
            taskId = "task-foreign-capacity-$index",
            waitMinutes = 1,
            ownerDeviceId = "device-foreign-capacity",
            bindingGeneration = 40,
            appWidgetInstanceId = "foreign-instance-$index",
          ),
        )
      }
      val current = focusActionEvent(
        eventId = "current-capacity",
        operationId = "operation-current-capacity",
        appWidgetId = 15_100,
        focusAction = NanoflowWidgetActionFactory.FOCUS_ACTION_COMPLETE,
        taskId = "task-current-capacity",
        waitMinutes = 1,
        ownerDeviceId = "device-current-capacity",
        bindingGeneration = 41,
        appWidgetInstanceId = "current-instance",
      )
      replayStore.persist(current)

      assertEquals("pending", replayStore.readLive().single { it.eventId == current.eventId }.status)
      val retired = replayStore.read().filter { it.status == NANOFLOW_WIDGET_REPLAY_RETIRED_OWNER }
      assertEquals(64, retired.size)
      assertTrue(replayStore.readArchive().size >= 64)
    } finally {
      context.widgetDataStore.edit { it.clear() }
    }
  }

  @Test
  fun `diagnostic export keeps owner groups and operation ids without credentials`() = runBlocking {
    val context: Context = RuntimeEnvironment.getApplication()
    val secure = context.getSharedPreferences("export-evidence", Context.MODE_PRIVATE)
    secure.edit().clear().commit()
    val exportStore = NanoflowWidgetStore(context, secure)
    NanoflowWidgetReplayEvidenceExporter.storeFactoryForTest = { exportStore }
    context.widgetDataStore.edit { it.clear() }
    val file = try {
      val replayStore = NanoflowWidgetReplayStore(context)
      replayStore.persist(
        focusActionEvent(
          eventId = "export-old",
          operationId = "operation-export-old",
          appWidgetId = 15_200,
          focusAction = NanoflowWidgetActionFactory.FOCUS_ACTION_COMPLETE,
          taskId = "task-export-old",
          waitMinutes = 1,
          ownerDeviceId = "device-export-old",
          bindingGeneration = 50,
          appWidgetInstanceId = "export-old-instance",
        ),
      )
      replayStore.persist(
        focusActionEvent(
          eventId = "export-review",
          operationId = "operation-export-review",
          appWidgetId = 15_201,
          focusAction = NanoflowWidgetActionFactory.FOCUS_ACTION_COMPLETE,
          taskId = "task-export-review",
          waitMinutes = 1,
          ownerDeviceId = "device-export-current",
          bindingGeneration = 51,
          appWidgetInstanceId = "export-current-instance",
        ).copy(status = "needs-review"),
      )
      NanoflowWidgetReplayEvidenceExporter.exportIfNeeded(context)
    } finally {
      NanoflowWidgetReplayEvidenceExporter.storeFactoryForTest = null
      context.widgetDataStore.edit { it.clear() }
      secure.edit().clear().commit()
    }
    val exported = assertNotNull(file)
    val text = exported.readText()
    assertTrue(text.contains("ownerGroups"))
    assertTrue(text.contains("operation-export-old"))
    assertTrue(text.contains("operation-export-review"))
    assertTrue(text.contains(NANOFLOW_WIDGET_REPLAY_RETIRED_OWNER))
    assertFalse(text.contains("widget-token"))
    assertFalse(text.contains("device-secret"))
    assertTrue(exported.delete())
  }


  @Test
  fun `async continuation enqueue failure maps to retry`() = runBlocking {
    val context = RuntimeEnvironment.getApplication()
    NanoflowWidgetFocusReplayWorker.continuationEnqueuerForTest = { _, _, _ ->
      error("synthetic async enqueue failure")
    }
    try {
      assertFalse(
        NanoflowWidgetFocusReplayWorker.enqueueContinuation(context, "device-async-failure", 1),
      )
    } finally {
      NanoflowWidgetFocusReplayWorker.continuationEnqueuerForTest = null
    }
  }

  @Test
  fun `gate action finishes promptly while a focus batch holds the replay lock`() = runBlocking {
    withBoundStore("device-gate-lock", 33, 14_033) { context, store, _, appWidgetId ->
      NanoflowWidgetDurableReplayCoordinator.storeFactoryForTest = { store }
      val lockHeld = CompletableDeferred<Unit>()
      val release = CompletableDeferred<Unit>()
      var optimisticCalls = 0
      var remoteCalls = 0
      NanoflowWidgetDurableReplayCoordinator.gateOptimisticPresentationHookForTest = { optimisticCalls += 1 }
      NanoflowWidgetDurableReplayCoordinator.gateEnqueueForTest = { _, _, _ -> }
      NanoflowWidgetGateActionHandler.remoteActionForTest = {
        remoteCalls += 1
        WidgetGateDelivery.CONFIRMED
      }
      val holder = launch(Dispatchers.Default) {
        NanoflowWidgetDurableReplayCoordinator.withReplayMutexForTest {
          lockHeld.complete(Unit)
          release.await()
        }
      }
      try {
        lockHeld.await()
        val intent = Intent(context, NanoflowWidgetReceiver::class.java).apply {
          action = NanoflowWidgetReceiver.ACTION_CLICK_ITEM
          putExtra(NanoflowWidgetReceiver.EXTRA_APP_WIDGET_ID, appWidgetId)
          putExtra(NanoflowWidgetReceiver.EXTRA_ITEM_TYPE, NanoflowWidgetActionFactory.ITEM_TYPE_GATE_ACTION)
          putExtra(NanoflowWidgetActionFactory.EXTRA_GATE_ACTION, NanoflowWidgetActionFactory.GATE_ACTION_READ)
          putExtra(NanoflowWidgetReceiver.EXTRA_GATE_ENTRY_ID, "entry-$appWidgetId")
        }
        withTimeout(4_000) {
          NanoflowWidgetDurableReplayCoordinator.submitGateAction(context, appWidgetId, intent)
        }
        assertEquals(1, optimisticCalls)
        assertEquals(0, remoteCalls)
        assertTrue(
          store.readDurableReplayEvents().any {
            it.kind == "gate-action" && it.entryId == "entry-$appWidgetId" && it.status == "pending"
          },
        )
      } finally {
        release.complete(Unit)
        holder.join()
        NanoflowWidgetGateActionHandler.remoteActionForTest = null
        NanoflowWidgetDurableReplayCoordinator.gateEnqueueForTest = null
        NanoflowWidgetDurableReplayCoordinator.gateOptimisticPresentationHookForTest = null
        NanoflowWidgetDurableReplayCoordinator.storeFactoryForTest = null
      }
    }
  }

  @Test
  fun `gate navigation finishes promptly while a focus batch holds the replay lock`() = runBlocking {
    withBoundStore("device-nav-lock", 34, 14_034) { context, store, _, appWidgetId ->
      NanoflowWidgetDurableReplayCoordinator.storeFactoryForTest = { store }
      val lockHeld = CompletableDeferred<Unit>()
      val release = CompletableDeferred<Unit>()
      val finished = CompletableDeferred<Unit>()
      val holder = launch(Dispatchers.Default) {
        NanoflowWidgetDurableReplayCoordinator.withReplayMutexForTest {
          lockHeld.complete(Unit)
          release.await()
        }
      }
      try {
        lockHeld.await()
        withTimeout(4_000) {
          NanoflowWidgetDurableReplayCoordinator.submitGateNavigation(context, appWidgetId, 1) {
            finished.complete(Unit)
          }
        }
        assertTrue(finished.isCompleted)
        assertTrue(store.readDurableReplayEvents().any { it.kind == "gate-navigation" })
      } finally {
        release.complete(Unit)
        holder.join()
        NanoflowWidgetDurableReplayCoordinator.storeFactoryForTest = null
      }
    }
  }

  @Test
  fun `focus action releases its receiver result before scheduling or network replay`() = runBlocking {
    withBoundStore("device-focus-receiver-finish", 56, 14_056) { context, store, _, appWidgetId ->
      NanoflowWidgetDurableReplayCoordinator.storeFactoryForTest = { store }
      val order = mutableListOf<String>()
      NanoflowWidgetDurableReplayCoordinator.focusReplayScheduleForTest = { order += "schedule" }
      NanoflowWidgetDurableReplayCoordinator.focusContinuationScheduleForTest = { order += "continuation" }
      val lockHeld = CompletableDeferred<Unit>()
      val releaseLock = CompletableDeferred<Unit>()
      val holder = launch(Dispatchers.Default) {
        NanoflowWidgetDurableReplayCoordinator.withReplayMutexForTest {
          lockHeld.complete(Unit)
          releaseLock.await()
        }
      }
      try {
        lockHeld.await()
        withTimeout(2_000) {
          NanoflowWidgetDurableReplayCoordinator.processFocusEvent(
            context = context,
            appWidgetId = appWidgetId,
            focusAction = NanoflowWidgetActionFactory.FOCUS_ACTION_WAIT_PRESET,
            taskId = "task-wait",
            waitMinutes = 5,
            targetIndex = null,
            focusSessionId = "session-wait",
            focusSessionUpdatedAt = "2026-12-30T03:59:58.123456+00:00",
            finish = { order += "finish" },
          )
        }
        assertEquals(listOf("finish", "schedule", "continuation"), order)
        assertTrue(store.readDurableReplayEvents().any {
          it.eventId.isNotBlank() &&
            it.focusAction == NanoflowWidgetActionFactory.FOCUS_ACTION_WAIT_PRESET &&
            it.focusSessionUpdatedAt == "2026-12-30T03:59:58.123456+00:00" &&
            it.status == "pending"
        })
      } finally {
        releaseLock.complete(Unit)
        holder.join()
        NanoflowWidgetDurableReplayCoordinator.focusContinuationScheduleForTest = null
        NanoflowWidgetDurableReplayCoordinator.focusReplayScheduleForTest = null
        NanoflowWidgetDurableReplayCoordinator.storeFactoryForTest = null
      }
    }
  }

  @Test
  fun `focus mutation keeps malformed or unrelated successful responses retryable`() = runBlocking {
    withBoundStore("device-focus-ack", 63, 14_063) { context, store, _, appWidgetId ->
      val session = "b88fd60e-3636-4f74-a53b-e39c76a46d91"
      val task = "d2b1c60b-2634-4ecd-a3a5-5e77d38b62ca"
      val operation = "c677172b-8f56-49ab-acb6-70e87c97fc67"
      val summary = WidgetSummaryResponse(trustState = "verified", sourceState = "cloud-confirmed",
        focus = WidgetFocusSummary(active = true, valid = true, focusSessionId = session))
      assertNotNull(store.commitAuthoritativeRefresh(store.beginAuthoritativeRefresh(appWidgetId).ticket,
        NanoflowWidgetAuthoritativeRefreshCommit(summary)))
      var responseBody = "{}"
      val repository = NanoflowWidgetRepository(context, store, focusActionTransport = { _, _, _ ->
        NanoflowWidgetRepository.HttpResponse(200, responseBody)
      })
      suspend fun submit() = runRemote {
        repository.completeFrontFocusTask(appWidgetId, task, operation, 63, session)
      }
      assertEquals(WidgetFocusRemoteOutcome.RETRY, submit())
      responseBody = """{"ok":true,"operationId":"$operation","action":"wait-front","taskId":"$task"}"""
      assertEquals(WidgetFocusRemoteOutcome.RETRY, submit())
      responseBody = """{"ok":true,"operationId":"$operation","action":"complete-front","taskId":"$task","receiptOnly":true}"""
      assertEquals(WidgetFocusRemoteOutcome.RETRY, submit())
      responseBody = """{"ok":true,"operationId":"$operation","action":"complete-front","taskId":"$task"}"""
      assertEquals(WidgetFocusRemoteOutcome.CONFIRMED, submit())
    }
  }

  @Test
  fun `focus replay arms the primary while delayed recovery persistence is waiting`() = runBlocking {
    val context = RuntimeEnvironment.getApplication()
    val firstRecoveryStarted = CompletableDeferred<Unit>()
    val releaseFirstRecovery = CompletableDeferred<Unit>()
    val primaryArmed = CompletableDeferred<Unit>()
    val operations = mutableListOf<String>()
    val scheduled = async {
      NanoflowWidgetFocusReplayWorker.schedulePending(
        context, "device-focus-wake", 1, listOf("first", "second"),
        enqueuePrimary = { primaryArmed.complete(Unit) },
        enqueueRecovery = { operationId ->
          operations += operationId
          if (operationId == "first") {
            firstRecoveryStarted.complete(Unit)
            releaseFirstRecovery.await()
          }
        },
      )
    }
    try {
      withTimeout(5_000) {
        firstRecoveryStarted.await()
        primaryArmed.await()
        assertFalse(scheduled.isCompleted)
      }
    } finally {
      releaseFirstRecovery.complete(Unit)
    }
    scheduled.await()
    assertEquals(listOf("first", "second"), operations)
  }

  @Test
  fun `focus replay attempts the delayed wakes even if primary enqueue fails`() = runBlocking {
    val context = RuntimeEnvironment.getApplication()
    val operations = mutableListOf<String>()
    val failure = IllegalStateException("primary enqueue failed")
    val actual = assertFailsWith<IllegalStateException> {
      NanoflowWidgetFocusReplayWorker.schedulePending(
        context, "device-focus-wake", 1, listOf("first", "second"),
        enqueuePrimary = { throw failure },
        enqueueRecovery = { operations += it },
      )
    }
    assertEquals(listOf("first", "second"), operations)
    assertEquals(failure.message, actual.message)
  }

  @Test
  fun `periodic recovery retains an incomplete Focus action when it is the only pending operation`() = runBlocking {
    withBoundStore("device-focus-incomplete-history", 62, 14_062) { context, store, _, appWidgetId ->
      val incomplete = focusActionEvent(
        eventId = "incomplete-focus",
        operationId = "original-focus-operation",
        appWidgetId = appWidgetId,
        focusAction = NanoflowWidgetActionFactory.FOCUS_ACTION_COMPLETE,
        taskId = "task-original",
        waitMinutes = 1,
        ownerDeviceId = "device-focus-incomplete-history",
        bindingGeneration = 62,
        appWidgetInstanceId = null,
      )
      store.persistDurableReplayEvent(incomplete)
      NanoflowWidgetFocusReplayWorker.storeFactoryForTest = { store }
      try {
        repeat(2) { NanoflowWidgetFocusReplayWorker.reschedulePending(context) }
        val retained = NanoflowWidgetReplayStore(context).read().single { it.eventId == incomplete.eventId }
        assertEquals("needs-review", retained.status)
        assertEquals(incomplete.operationId, retained.operationId)
        assertEquals(incomplete.taskId, retained.taskId)
        assertTrue(store.takeoverDurableReplayEvents(incomplete.ownerDeviceId, 62).isEmpty())
      } finally {
        NanoflowWidgetFocusReplayWorker.storeFactoryForTest = null
      }
    }
  }

  @Test
  fun `background focus batch rejects local-only wait without opening the menu`() = runBlocking {
    withBoundStore("device-wait-local", 44, 14_044) { context, store, _, appWidgetId ->
      NanoflowWidgetDurableReplayCoordinator.storeFactoryForTest = { store }
      val instanceId = requireNotNull(store.readInstanceId(appWidgetId))
      val wait = focusActionEvent(
        eventId = "legacy-wait",
        operationId = "operation-legacy-wait",
        appWidgetId = appWidgetId,
        focusAction = NanoflowWidgetActionFactory.FOCUS_ACTION_WAIT,
        taskId = null,
        waitMinutes = 1,
        ownerDeviceId = "device-wait-local",
        bindingGeneration = 44,
        appWidgetInstanceId = instanceId,
      )
      store.persistDurableReplayEvent(wait)
      var hookCalls = 0
      NanoflowWidgetDurableReplayCoordinator.focusReplayHookForTest = { hookCalls += 1 }
      try {
        val result = NanoflowWidgetDurableReplayCoordinator.recoverFocusBatch(context, "device-wait-local", 44)
        assertEquals(0, hookCalls)
        assertEquals("rejected", store.readDurableReplayEvents().single { it.eventId == wait.eventId }.status)
        assertFalse(result.remaining)
      } finally {
        NanoflowWidgetDurableReplayCoordinator.focusReplayHookForTest = null
        NanoflowWidgetDurableReplayCoordinator.storeFactoryForTest = null
      }
    }
  }

  @Test
  fun `focus continuation executes a second worker pass after remaining work`() = runBlocking {
    val context = RuntimeEnvironment.getApplication()
    var runs = 0
    var continuationCalls = 0
    NanoflowWidgetFocusReplayWorker.batchRunnerForTest = { _, _, _ ->
      runs += 1
      if (runs == 1) {
        NanoflowWidgetFocusReplayBatchResult(retryRequired = false, remaining = true)
      } else {
        NanoflowWidgetFocusReplayBatchResult(retryRequired = false, remaining = false)
      }
    }
    NanoflowWidgetFocusReplayWorker.continuationEnqueuerForTest = { _, _, _ ->
      continuationCalls += 1
    }
    try {
      val input = workDataOf(
        "ownerDeviceId" to "device-continuation-exec",
        "bindingGeneration" to 91,
      )
      val first = TestListenableWorkerBuilder<NanoflowWidgetFocusReplayWorker>(context)
        .setInputData(input)
        .build()
      assertTrue(first.doWork() is ListenableWorker.Result.Success)
      assertEquals(1, continuationCalls)

      // The continuation is a real second worker pass, not a policy flag.
      val second = TestListenableWorkerBuilder<NanoflowWidgetFocusReplayWorker>(context)
        .setInputData(input)
        .build()
      assertTrue(second.doWork() is ListenableWorker.Result.Success)
      assertEquals(2, runs)
      assertEquals(1, continuationCalls)
    } finally {
      NanoflowWidgetFocusReplayWorker.batchRunnerForTest = null
      NanoflowWidgetFocusReplayWorker.continuationEnqueuerForTest = null
    }
  }

  @Test
  fun `gate receiver returns while a worker remote action is blocked`() = runBlocking {
    withBoundStore("device-gate-slow", 55, 14_055) { context, store, _, appWidgetId ->
      NanoflowWidgetDurableReplayCoordinator.storeFactoryForTest = { store }
      NanoflowWidgetDurableReplayCoordinator.gateEnqueueForTest = { _, _, _ -> }
      val remoteStarted = CompletableDeferred<Unit>()
      val releaseRemote = CompletableDeferred<WidgetGateDelivery>()
      var remoteCalls = 0
      NanoflowWidgetGateActionHandler.remoteActionForTest = { _ ->
        remoteCalls += 1
        remoteStarted.complete(Unit)
        releaseRemote.await()
      }
      val instanceId = requireNotNull(store.readInstanceId(appWidgetId))
      val workerEvent = NanoflowWidgetReplayEvent(
        eventId = "worker-slow",
        operationId = "operation-worker-slow",
        kind = "gate-action",
        appWidgetId = appWidgetId,
        gateAction = NanoflowWidgetActionFactory.GATE_ACTION_READ,
        entryId = "entry-slow",
        appWidgetInstanceId = instanceId,
        ownerDeviceId = "device-gate-slow",
        bindingGeneration = 55,
        createdAtMs = 1,
        updatedAtMs = 1,
      )
      val workerIntent = Intent(context, NanoflowWidgetReceiver::class.java).apply {
        putExtra(NanoflowWidgetActionFactory.EXTRA_GATE_ACTION, NanoflowWidgetActionFactory.GATE_ACTION_READ)
        putExtra(NanoflowWidgetReceiver.EXTRA_GATE_ENTRY_ID, "entry-slow")
      }
      val worker = launch(Dispatchers.Default) {
        NanoflowWidgetGateActionHandler.handle(context, appWidgetId, workerIntent, workerEvent)
      }
      try {
        withTimeout(2_000) { remoteStarted.await() }
        val fastIntent = Intent(context, NanoflowWidgetReceiver::class.java).apply {
          action = NanoflowWidgetReceiver.ACTION_CLICK_ITEM
          putExtra(NanoflowWidgetReceiver.EXTRA_APP_WIDGET_ID, appWidgetId)
          putExtra(NanoflowWidgetReceiver.EXTRA_ITEM_TYPE, NanoflowWidgetActionFactory.ITEM_TYPE_GATE_ACTION)
          putExtra(NanoflowWidgetActionFactory.EXTRA_GATE_ACTION, NanoflowWidgetActionFactory.GATE_ACTION_READ)
          putExtra(NanoflowWidgetReceiver.EXTRA_GATE_ENTRY_ID, "entry-fast")
        }
        withTimeout(2_000) {
          NanoflowWidgetDurableReplayCoordinator.submitGateAction(context, appWidgetId, fastIntent)
        }
        assertTrue(store.readDurableReplayEvents().any { it.entryId == "entry-fast" })
        assertEquals(1, remoteCalls)
      } finally {
        releaseRemote.complete(WidgetGateDelivery.RETRY)
        worker.join()
        NanoflowWidgetGateActionHandler.remoteActionForTest = null
        NanoflowWidgetDurableReplayCoordinator.gateEnqueueForTest = null
        NanoflowWidgetDurableReplayCoordinator.storeFactoryForTest = null
      }
    }
  }

  @Test
  fun `stale gate optimistic snapshot still sends the persisted remote operation`() = runBlocking {
    withBoundStore("device-gate-stale", 58, 14_058) { context, store, _, appWidgetId ->
      val event = NanoflowWidgetReplayEvent(
        eventId = "gate-stale",
        operationId = "gate-stale-operation",
        kind = "gate-action",
        appWidgetId = appWidgetId,
        gateAction = NanoflowWidgetActionFactory.GATE_ACTION_READ,
        entryId = "entry-stale",
        appWidgetInstanceId = store.readInstanceId(appWidgetId),
        ownerDeviceId = "device-gate-stale",
        bindingGeneration = 58,
        createdAtMs = 1L,
        updatedAtMs = 1L,
      )
      val intent = Intent(context, NanoflowWidgetReceiver::class.java).apply {
        action = NanoflowWidgetReceiver.ACTION_CLICK_ITEM
        putExtra(NanoflowWidgetReceiver.EXTRA_APP_WIDGET_ID, appWidgetId)
        putExtra(NanoflowWidgetReceiver.EXTRA_ITEM_TYPE, NanoflowWidgetActionFactory.ITEM_TYPE_GATE_ACTION)
        putExtra(NanoflowWidgetActionFactory.EXTRA_GATE_ACTION, NanoflowWidgetActionFactory.GATE_ACTION_READ)
        putExtra(NanoflowWidgetReceiver.EXTRA_GATE_ENTRY_ID, "entry-stale")
      }
      var optimisticCalls = 0
      var remoteCalls = 0
      NanoflowWidgetGateActionHandler.optimisticActionForTest = { _, _, _, _ ->
        optimisticCalls += 1
        WidgetOptimisticResult.RejectedStale
      }
      NanoflowWidgetGateActionHandler.remoteActionForTest = { received ->
        remoteCalls += 1
        assertEquals("gate-stale-operation", received.operationId)
        WidgetGateDelivery.RETRY
      }
      try {
        val delivery = NanoflowWidgetGateActionHandler.handle(context, appWidgetId, intent, event)

        assertEquals(WidgetGateDelivery.RETRY, delivery)
        assertEquals(1, optimisticCalls)
        assertEquals(1, remoteCalls)
      } finally {
        NanoflowWidgetGateActionHandler.optimisticActionForTest = null
        NanoflowWidgetGateActionHandler.remoteActionForTest = null
      }
    }
  }

  @Test
  fun `gate journal read failure retries instead of reporting success`() = runBlocking {
    val context: Context = RuntimeEnvironment.getApplication()
    NanoflowWidgetDurableReplayCoordinator.storeFactoryForTest = null
    context.widgetDataStore.edit { it[stringPreferencesKey("replay.durableEvents")] = "{not-json" }
    try {
      assertTrue(NanoflowWidgetDurableReplayCoordinator.recoverGateEvent(context, "missing"))
    } finally {
      context.widgetDataStore.edit { it.clear() }
    }
  }

  @Test
  fun `gate tap without an entry id never falls back to the current selection`() = runBlocking {
    withBoundStore("device-gate-missing-target", 59, 14_059) { context, store, _, appWidgetId ->
      context.widgetDataStore.edit { it[gateSelectedEntryIdKey(appWidgetId)] = "another-entry" }
      val intent = Intent().putExtra(
        NanoflowWidgetActionFactory.EXTRA_GATE_ACTION,
        NanoflowWidgetActionFactory.GATE_ACTION_COMPLETE,
      )
      NanoflowWidgetDurableReplayCoordinator.storeFactoryForTest = { store }
      NanoflowWidgetDurableReplayCoordinator.gateEnqueueForTest = { _, _, _ -> error("invalid action was scheduled") }
      try {
        NanoflowWidgetDurableReplayCoordinator.submitGateAction(context, appWidgetId, intent)
        assertTrue(store.readDurableReplayEvents().isEmpty())
        assertEquals("another-entry", store.readGateSelectedEntryId(appWidgetId))
      } finally {
        NanoflowWidgetDurableReplayCoordinator.gateEnqueueForTest = null
        NanoflowWidgetDurableReplayCoordinator.storeFactoryForTest = null
      }
    }
  }

  @Test
  fun `periodic recovery removes incomplete Gate actions from the retry queue and retains the operation`() = runBlocking {
    withBoundStore("device-gate-incomplete-history", 60, 14_060) { context, store, _, appWidgetId ->
      val incomplete = event("incomplete-gate", "operation-kept", "gate-action", appWidgetId,
        "device-gate-incomplete-history", 60).copy(entryId = null, appWidgetInstanceId = store.readInstanceId(appWidgetId))
      store.persistDurableReplayEvent(incomplete)

      repeat(2) { NanoflowWidgetGateReplayWorker.reschedulePending(context, store) }

      val retained = NanoflowWidgetReplayStore(context).read().single { it.eventId == incomplete.eventId }
      assertEquals("needs-review", retained.status)
      assertEquals(incomplete.operationId, retained.operationId)
      assertNull(retained.entryId)
      assertTrue(store.takeoverDurableReplayEvents(incomplete.ownerDeviceId, 60).isEmpty())
    }
  }

  @Test
  fun `legacy gate navigation without instance id retires with evidence`() = runBlocking {
    withBoundStore("device-gate-legacy", 56, 14_056) { context, store, _, appWidgetId ->
      NanoflowWidgetDurableReplayCoordinator.storeFactoryForTest = { store }
      val event = NanoflowWidgetReplayEvent(
        eventId = "legacy-nav",
        operationId = "operation-legacy-nav",
        kind = "gate-navigation",
        appWidgetId = appWidgetId,
        delta = 1,
        appWidgetInstanceId = null,
        ownerDeviceId = "device-gate-legacy",
        bindingGeneration = 56,
        createdAtMs = 1,
        updatedAtMs = 1,
      )
      store.persistDurableReplayEvent(event)
      try {
        assertFalse(NanoflowWidgetDurableReplayCoordinator.recoverGateNavigation(context, event.eventId))
        val stored = store.readDurableReplayEvents().single { it.eventId == event.eventId }
        assertEquals("rejected", stored.status)
        assertTrue(stored.lastError.orEmpty().contains("legacy gate-navigation missing instance id"))
      } finally {
        NanoflowWidgetDurableReplayCoordinator.storeFactoryForTest = null
      }
    }
  }

  @Test
  fun `gate enqueue survives receiver cancellation within its short bound`() = runBlocking {
    withBoundStore("device-gate-cancel", 57, 14_057) { context, store, _, appWidgetId ->
      NanoflowWidgetDurableReplayCoordinator.storeFactoryForTest = { store }
      val enqueueEntered = CompletableDeferred<Unit>()
      val releaseEnqueue = CompletableDeferred<Unit>()
      val enqueueFinished = CompletableDeferred<Unit>()
      NanoflowWidgetDurableReplayCoordinator.gateEnqueueForTest = { _, _, _ ->
        enqueueEntered.complete(Unit)
        releaseEnqueue.await()
        enqueueFinished.complete(Unit)
      }
      val intent = Intent(context, NanoflowWidgetReceiver::class.java).apply {
        action = NanoflowWidgetReceiver.ACTION_CLICK_ITEM
        putExtra(NanoflowWidgetReceiver.EXTRA_APP_WIDGET_ID, appWidgetId)
        putExtra(NanoflowWidgetReceiver.EXTRA_ITEM_TYPE, NanoflowWidgetActionFactory.ITEM_TYPE_GATE_ACTION)
        putExtra(NanoflowWidgetActionFactory.EXTRA_GATE_ACTION, NanoflowWidgetActionFactory.GATE_ACTION_READ)
        putExtra(NanoflowWidgetReceiver.EXTRA_GATE_ENTRY_ID, "entry-cancel")
      }
      val job = launch(Dispatchers.Default) {
        NanoflowWidgetDurableReplayCoordinator.submitGateAction(context, appWidgetId, intent)
      }
      try {
        withTimeout(2_000) { enqueueEntered.await() }
        job.cancel()
        releaseEnqueue.complete(Unit)
        job.join()
        assertTrue(enqueueFinished.isCompleted)
        assertTrue(store.readDurableReplayEvents().any { it.entryId == "entry-cancel" })
      } finally {
        NanoflowWidgetDurableReplayCoordinator.gateEnqueueForTest = null
        NanoflowWidgetDurableReplayCoordinator.storeFactoryForTest = null
      }
    }
  }

}
