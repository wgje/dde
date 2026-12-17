package app.nanoflow.host

import android.content.Context
import android.content.Intent
import android.content.SharedPreferences
import androidx.datastore.preferences.core.booleanPreferencesKey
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
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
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
        render = { _, _ ->
          renderAttempts += 1
          true
        },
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
    )
    val replayStore = NanoflowWidgetReplayStore(RuntimeEnvironment.getApplication())
    replayStore.persist(event)
    val recovered = replayStore.takeover("device-focus", 12, "runtime-focus").single()
    assertEquals(event.operationId, recovered.operationId)
    assertEquals(event.focusAction, recovered.focusAction)
    assertEquals(event.taskId, recovered.taskId)
    assertEquals(12, recovered.bindingGeneration)

    val payload = WidgetFocusPromoteRequestPayload(
      action = event.focusAction!!,
      taskId = event.taskId,
      waitMinutes = event.waitMinutes,
      operationId = event.operationId,
      originBindingGeneration = event.bindingGeneration,
    )
    val json = Json.parseToJsonElement(Json.encodeToString(WidgetFocusPromoteRequestPayload.serializer(), payload)).jsonObject
    assertEquals(event.operationId, json.getValue("operationId").jsonPrimitive.content)
    assertEquals("12", json.getValue("originBindingGeneration").jsonPrimitive.content)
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
  fun `focus replay work is network constrained and duplicate enqueue keeps one item`() {
    val context = RuntimeEnvironment.getApplication()
    val configuration = Configuration.Builder()
      .setExecutor { }
      .setTaskExecutor(SynchronousExecutor())
      .build()
    WorkManagerTestInitHelper.initializeTestWorkManager(context, configuration)
    try {
      repeat(2) {
        NanoflowWidgetFocusReplayWorker.schedule(context, "focus-network-owner", 4)
          .result.get(5, TimeUnit.SECONDS)
      }
      val work = WorkManager.getInstance(context)
        .getWorkInfosForUniqueWork(NanoflowWidgetFocusReplayWorker.uniqueWorkName("focus-network-owner", 4))
        .get(5, TimeUnit.SECONDS)
        .single()
      assertEquals(NetworkType.CONNECTED, work.constraints.requiredNetworkType)
      assertTrue(work.state == WorkInfo.State.ENQUEUED || work.state == WorkInfo.State.RUNNING)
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
        replayStore.persist(stale)
        replayStore.persist(current)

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
        NanoflowWidgetFocusReplayWorker.storeFactoryForTest = null
      }
    } finally {
      NanoflowWidgetFocusReplayWorker.storeFactoryForTest = null
      WorkManagerTestInitHelper.closeWorkDatabase()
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
    assertFalse(isFocusReplayIncarnationCurrent(null, "instance"))
    assertFalse(isFocusReplayIncarnationCurrent("old", "new"))
    assertTrue(isFocusReplayIncarnationCurrent("instance", "instance"))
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

  @Test
  fun `gate foreground replay rejects a missing widget instance before remote write`() = runBlocking {
    withBoundStore("device-gate-null-instance", 60, 14_060) { context, store, _, appWidgetId ->
      NanoflowWidgetDurableReplayCoordinator.storeFactoryForTest = { store }
      val binding = assertNotNull(store.readBinding())
      val event = event(
        "gate-null-instance",
        "operation-gate-null-instance",
        "gate-action",
        appWidgetId,
        binding.deviceId,
        binding.bindingGeneration,
      )
      store.persistDurableReplayEvent(event)
      var remoteCalls = 0
      NanoflowWidgetGateActionHandler.remoteActionForTest = {
        remoteCalls += 1
        WidgetGateDelivery.CONFIRMED
      }
      try {
        NanoflowWidgetDurableReplayCoordinator.replayGateAction(context, store, event)
        assertEquals(0, remoteCalls)
        val stored = store.readDurableReplayEvents().single { it.eventId == event.eventId }
        assertEquals("rejected", stored.status)
        assertTrue(stored.lastError.orEmpty().contains("incarnation"))
      } finally {
        NanoflowWidgetGateActionHandler.remoteActionForTest = null
        NanoflowWidgetDurableReplayCoordinator.storeFactoryForTest = null
      }
    }
  }

  @Test
  fun `gate rejection restores the matching optimistic preimage`() = runBlocking {
    withBoundStore("device-gate-preimage", 61, 14_061) { context, store, _, appWidgetId ->
      val entryId = "entry-$appWidgetId"
      commitGateSummary(store, appWidgetId, gateSummary(entryId, "private gate payload"))
      val binding = assertNotNull(store.readBinding())
      val instanceId = assertNotNull(store.readInstanceId(appWidgetId))
      val event = event(
        "gate-preimage",
        "operation-gate-preimage",
        "gate-action",
        appWidgetId,
        binding.deviceId,
        binding.bindingGeneration,
      ).copy(appWidgetInstanceId = instanceId)
      val repository = NanoflowWidgetRepository(context, store)

      val applied = repository.applyOptimisticBlackBoxAction(
        appWidgetId,
        entryId,
        BlackBoxEntryAction.READ,
        event,
      )
      assertTrue(applied is WidgetOptimisticResult.Committed)
      assertTrue(store.readSummary(appWidgetId)!!.blackBox.previews.isEmpty())

      val recovery = store.recoverGateOptimisticVisual(appWidgetId, event, "rejected")
      assertEquals(NanoflowWidgetGateVisualRecoveryKind.RESTORED, recovery.kind)
      assertNotNull(recovery.ticket)
      val restored = assertNotNull(store.readSummary(appWidgetId))
      assertEquals(entryId, restored.blackBox.previews.single().entryId)
      assertEquals(null, restored.code)
    }
  }

  @Test
  fun `gate needs review restores prior state with an explicit review marker`() = runBlocking {
    withBoundStore("device-gate-review", 62, 14_062) { context, store, _, appWidgetId ->
      val entryId = "entry-$appWidgetId"
      commitGateSummary(store, appWidgetId, gateSummary(entryId, "private gate payload"))
      val binding = assertNotNull(store.readBinding())
      val instanceId = assertNotNull(store.readInstanceId(appWidgetId))
      val event = event(
        "gate-review",
        "operation-gate-review",
        "gate-action",
        appWidgetId,
        binding.deviceId,
        binding.bindingGeneration,
      ).copy(appWidgetInstanceId = instanceId)
      val repository = NanoflowWidgetRepository(context, store)
      assertTrue(
        repository.applyOptimisticBlackBoxAction(
          appWidgetId,
          entryId,
          BlackBoxEntryAction.COMPLETE,
          event,
        ) is WidgetOptimisticResult.Committed,
      )

      val recovery = store.recoverGateOptimisticVisual(appWidgetId, event, "needs-review")
      assertEquals(NanoflowWidgetGateVisualRecoveryKind.NEEDS_REVIEW, recovery.kind)
      val reviewed = assertNotNull(store.readSummary(appWidgetId))
      assertEquals(entryId, reviewed.blackBox.previews.single().entryId)
      assertEquals(WIDGET_GATE_REPLAY_REVIEW_CODE, reviewed.code)
      assertTrue(reviewed.degradedReasons.contains("gate-replay-needs-review"))
    }
  }

  @Test
  fun `older gate preimage never overwrites a newer publication or selection`() = runBlocking {
    withBoundStore("device-gate-aba", 63, 14_063) { context, store, _, appWidgetId ->
      val entryId = "entry-$appWidgetId"
      commitGateSummary(store, appWidgetId, gateSummary(entryId, "private gate payload"))
      val binding = assertNotNull(store.readBinding())
      val instanceId = assertNotNull(store.readInstanceId(appWidgetId))
      val event = event(
        "gate-aba",
        "operation-gate-aba",
        "gate-action",
        appWidgetId,
        binding.deviceId,
        binding.bindingGeneration,
      ).copy(appWidgetInstanceId = instanceId)
      val repository = NanoflowWidgetRepository(context, store)
      assertTrue(
        repository.applyOptimisticBlackBoxAction(
          appWidgetId,
          entryId,
          BlackBoxEntryAction.READ,
          event,
        ) is WidgetOptimisticResult.Committed,
      )
      val optimistic = assertNotNull(store.readSummary(appWidgetId))
      commitGateSummary(store, appWidgetId, optimistic)

      val afterAba = store.recoverGateOptimisticVisual(appWidgetId, event, "rejected")
      assertEquals(NanoflowWidgetGateVisualRecoveryKind.NOT_APPLIED, afterAba.kind)
      assertTrue(store.readSummary(appWidgetId)!!.blackBox.previews.isEmpty())
    }

    withBoundStore("device-gate-selection", 64, 14_064) { context, store, _, appWidgetId ->
      val entryId = "entry-$appWidgetId"
      commitGateSummary(store, appWidgetId, gateSummary(entryId, "private gate payload"))
      val binding = assertNotNull(store.readBinding())
      val instanceId = assertNotNull(store.readInstanceId(appWidgetId))
      val event = event(
        "gate-selection",
        "operation-gate-selection",
        "gate-action",
        appWidgetId,
        binding.deviceId,
        binding.bindingGeneration,
      ).copy(appWidgetInstanceId = instanceId)
      val repository = NanoflowWidgetRepository(context, store)
      assertTrue(
        repository.applyOptimisticBlackBoxAction(
          appWidgetId,
          entryId,
          BlackBoxEntryAction.READ,
          event,
        ) is WidgetOptimisticResult.Committed,
      )
      store.persistGateSelectedEntryId(appWidgetId, "newer-selection")

      val afterSelection = store.recoverGateOptimisticVisual(appWidgetId, event, "rejected")
      assertEquals(NanoflowWidgetGateVisualRecoveryKind.NOT_APPLIED, afterSelection.kind)
      assertTrue(store.readSummary(appWidgetId)!!.blackBox.previews.isEmpty())
    }
  }

  @Test
  fun `privacy mode purges gate preimages and never restores plaintext`() = runBlocking {
    withBoundStore("device-gate-privacy", 65, 14_065) { context, store, _, appWidgetId ->
      val entryId = "entry-$appWidgetId"
      commitGateSummary(store, appWidgetId, gateSummary(entryId, "private gate payload"))
      val binding = assertNotNull(store.readBinding())
      val instanceId = assertNotNull(store.readInstanceId(appWidgetId))
      val event = event(
        "gate-privacy",
        "operation-gate-privacy",
        "gate-action",
        appWidgetId,
        binding.deviceId,
        binding.bindingGeneration,
      ).copy(appWidgetInstanceId = instanceId)
      val repository = NanoflowWidgetRepository(context, store)
      assertTrue(
        repository.applyOptimisticBlackBoxAction(
          appWidgetId,
          entryId,
          BlackBoxEntryAction.READ,
          event,
        ) is WidgetOptimisticResult.Committed,
      )

      store.setPrivacyMode(true)
      val afterPrivacy = context.widgetDataStore.data.first()
      assertTrue(afterPrivacy.asMap().keys.none { it.name.contains(".gateRollback.") })
      assertTrue(afterPrivacy.asMap().values.none { it.toString().contains("private gate payload") })

      val recovery = store.recoverGateOptimisticVisual(appWidgetId, event, "needs-review")
      assertEquals(NanoflowWidgetGateVisualRecoveryKind.NEEDS_REVIEW, recovery.kind)
      val reviewed = assertNotNull(store.readSummary(appWidgetId))
      assertEquals(WIDGET_GATE_REPLAY_REVIEW_CODE, reviewed.code)
      assertTrue(context.widgetDataStore.data.first().asMap().values.none {
        it.toString().contains("private gate payload")
      })
    }
  }

  @Test
  fun `missing privacy preference is treated as disabled during gate review recovery`() = runBlocking {
    withBoundStore("device-gate-privacy-null", 66, 14_066) { context, store, _, appWidgetId ->
      val entryId = "entry-$appWidgetId"
      commitGateSummary(store, appWidgetId, gateSummary(entryId, "private gate payload"))
      context.widgetDataStore.edit { prefs ->
        prefs.remove(booleanPreferencesKey("settings.privacyMode"))
      }
      val binding = assertNotNull(store.readBinding())
      val instanceId = assertNotNull(store.readInstanceId(appWidgetId))
      val event = event(
        "gate-privacy-null",
        "operation-gate-privacy-null",
        "gate-action",
        appWidgetId,
        binding.deviceId,
        binding.bindingGeneration,
      ).copy(appWidgetInstanceId = instanceId)

      val recovery = store.recoverGateOptimisticVisual(appWidgetId, event, "needs-review")
      assertEquals(NanoflowWidgetGateVisualRecoveryKind.NEEDS_REVIEW, recovery.kind)
      assertNotNull(recovery.ticket)
      assertEquals(WIDGET_GATE_REPLAY_REVIEW_CODE, store.readSummary(appWidgetId)?.code)
    }
  }

  @Test
  fun `gate recovery rechecks widget instance inside the commit transaction`() = runBlocking {
    withBoundStore("device-gate-instance-race", 67, 14_067) { context, store, _, appWidgetId ->
      val entryId = "entry-$appWidgetId"
      commitGateSummary(store, appWidgetId, gateSummary(entryId, "private gate payload"))
      val binding = assertNotNull(store.readBinding())
      val instanceId = assertNotNull(store.readInstanceId(appWidgetId))
      val event = event(
        "gate-instance-race",
        "operation-gate-instance-race",
        "gate-action",
        appWidgetId,
        binding.deviceId,
        binding.bindingGeneration,
      ).copy(appWidgetInstanceId = instanceId)
      val repository = NanoflowWidgetRepository(context, store)
      assertTrue(
        repository.applyOptimisticBlackBoxAction(
          appWidgetId,
          entryId,
          BlackBoxEntryAction.READ,
          event,
        ) is WidgetOptimisticResult.Committed,
      )
      val optimistic = assertNotNull(store.readSummary(appWidgetId))
      gateRecoveryBeforeCommitForTest = {
        store.persistInstanceId(appWidgetId, "instance-replaced-before-commit")
      }
      try {
        val recovery = store.recoverGateOptimisticVisual(appWidgetId, event, "rejected")
        assertEquals(NanoflowWidgetGateVisualRecoveryKind.NOT_APPLIED, recovery.kind)
        assertEquals(optimistic, store.readSummary(appWidgetId))
      } finally {
        gateRecoveryBeforeCommitForTest = null
      }
    }

    withBoundStore("device-gate-instance-review-race", 68, 14_068) { context, store, _, appWidgetId ->
      val entryId = "entry-$appWidgetId"
      commitGateSummary(store, appWidgetId, gateSummary(entryId, "private gate payload"))
      val binding = assertNotNull(store.readBinding())
      val instanceId = assertNotNull(store.readInstanceId(appWidgetId))
      val event = event(
        "gate-instance-review-race",
        "operation-gate-instance-review-race",
        "gate-action",
        appWidgetId,
        binding.deviceId,
        binding.bindingGeneration,
      ).copy(appWidgetInstanceId = instanceId)
      val before = assertNotNull(store.readSummary(appWidgetId))
      gateRecoveryBeforeCommitForTest = {
        store.persistInstanceId(appWidgetId, "instance-replaced-before-review-commit")
      }
      try {
        val recovery = store.recoverGateOptimisticVisual(appWidgetId, event, "needs-review")
        assertEquals(NanoflowWidgetGateVisualRecoveryKind.NOT_APPLIED, recovery.kind)
        assertEquals(before, store.readSummary(appWidgetId))
        assertNull(store.readSummary(appWidgetId)?.code)
      } finally {
        gateRecoveryBeforeCommitForTest = null
      }
    }
  }

  private suspend fun commitGateSummary(
    store: NanoflowWidgetStore,
    appWidgetId: Int,
    summary: WidgetSummaryResponse,
  ) {
    val start = store.beginAuthoritativeRefresh(appWidgetId)
    assertNotNull(
      store.commitAuthoritativeRefresh(
        start.ticket,
        NanoflowWidgetAuthoritativeRefreshCommit(summary = summary),
      ),
    )
  }

  private fun gateSummary(entryId: String, content: String): WidgetSummaryResponse {
    val preview = WidgetGatePreview(
      entryId = entryId,
      content = content,
      projectTitle = "private project",
      valid = true,
    )
    return WidgetSummaryResponse(
      freshnessState = "fresh",
      trustState = "verified",
      sourceState = "cloud-confirmed",
      cloudUpdatedAt = "2026-12-17T00:00:00Z",
      blackBox = WidgetBlackBoxSummary(
        pendingCount = 1,
        unreadCount = 1,
        previews = listOf(preview),
        gatePreview = preview,
      ),
    )
  }

}