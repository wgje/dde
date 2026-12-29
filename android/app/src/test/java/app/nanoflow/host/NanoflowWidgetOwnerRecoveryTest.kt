package app.nanoflow.host

import android.content.Context
import android.content.SharedPreferences
import androidx.datastore.preferences.core.edit
import androidx.datastore.preferences.core.stringPreferencesKey
import androidx.test.core.app.ApplicationProvider
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.sync.Mutex
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.int
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.shadows.ShadowLog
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

  private suspend fun seedActiveBindingWithSummary(
    appWidgetId: Int,
    summary: WidgetSummaryResponse? = WidgetSummaryResponse(
      trustState = "trusted",
      sourceState = "cloud-confirmed",
      entryUrl = "./#/projects",
    ),
  ): WidgetDeviceIdentity {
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
    if (summary != null) {
      val start = store.beginAuthoritativeRefresh(appWidgetId)
      assertNotNull(store.commitAuthoritativeRefresh(start.ticket, NanoflowWidgetAuthoritativeRefreshCommit(summary)))
    }
    return deviceIdentity
  }

  @Test fun `ambiguous focus summary keeps the bound widget workspace reachable`(): Unit = runBlocking {
    resetWidgetState()
    try {
      seedActiveBindingWithSummary(
        7,
        WidgetSummaryResponse(
          trustState = "provisional",
          sourceState = "cloud-confirmed",
          degradedReasons = listOf("ambiguous-active-session"),
          entryUrl = "./#/projects",
        ),
      )
      val repository = NanoflowWidgetRepository(context, store)
      assertEquals("provisional", store.readSummary(7)?.trustState)
      assertFalse(repository.shouldBootstrap(7))
      val launchUri = repository.buildLaunchUri(7, NanoFlowEntrySource.WIDGET, NanoFlowLaunchIntent.OPEN_WORKSPACE)
      assertEquals("/projects", launchUri.fragment)

      val refresh = store.beginAuthoritativeRefresh(7)
      assertNotNull(store.commitAuthoritativeRefresh(
        refresh.ticket,
        NanoflowWidgetAuthoritativeRefreshCommit(
          summary = WidgetSummaryResponse(trustState = "auth-required", code = "INSTANCE_NOT_ACTIVE"),
        ),
      ))
      assertTrue(repository.shouldBootstrap(7))
    } finally {
      resetWidgetState()
    }
  }

  @Test fun `completed gate entry with uncached remaining items is removed optimistically`(): Unit = runBlocking {
    resetWidgetState()
    try {
      val clicked = WidgetGatePreview(
        entryId = "entry-clicked",
        projectId = "project-1",
        projectTitle = "NanoFlow",
        content = "最后一条已缓存的大门任务",
        isRead = false,
        createdAt = "2026-12-28T01:00:00Z",
        updatedAt = "2026-12-28T01:00:00Z",
        valid = true,
      )
      val identity = seedActiveBindingWithSummary(
        7,
        WidgetSummaryResponse(
          trustState = "verified",
          sourceState = "cloud-confirmed",
          entryUrl = "./#/projects",
          blackBox = WidgetBlackBoxSummary(
            pendingCount = 4,
            unreadCount = 0,
            previews = listOf(clicked),
            gatePreview = clicked,
          ),
        ),
      )
      val repository = NanoflowWidgetRepository(context, store)

      val result = repository.applyOptimisticBlackBoxAction(
        appWidgetId = 7,
        entryId = clicked.entryId!!,
        action = BlackBoxEntryAction.COMPLETE,
        event = NanoflowWidgetReplayEvent(
          eventId = "gate-complete-entry-clicked",
          operationId = "gate-complete-operation",
          kind = "gate-action",
          appWidgetId = 7,
          gateAction = BlackBoxEntryAction.COMPLETE.wireValue,
          entryId = clicked.entryId,
          appWidgetInstanceId = store.readInstanceId(7),
          ownerDeviceId = identity.deviceId,
          bindingGeneration = 3,
          createdAtMs = 1L,
          updatedAtMs = 1L,
        ),
      )

      assertIs<WidgetOptimisticResult.Committed<WidgetBlackBoxOptimisticSnapshot>>(result)
      val patched = assertNotNull(store.readSummary(7))
      assertEquals(3, patched.blackBox.pendingCount)
      assertTrue(patched.blackBox.previews.isEmpty())
      assertNull(patched.blackBox.gatePreview.entryId)
      assertNull(store.readGateSelectedEntryId(7))
      assertTrue(resolveRenderableGateEntriesForBlackBox(patched.blackBox, privacyMode = false).isEmpty())
      val model = repository.buildRenderModel(7)
      assertTrue(model.isGateMode)
      assertEquals(3, model.blackBoxCount)
      assertNull(model.displayedGateEntryId)
      assertFalse(model.displayedGateEntryIsActionable)
    } finally {
      resetWidgetState()
    }
  }

  @Test fun `pending replacement token refreshes through summary without forcing bootstrap`(): Unit = runBlocking {
    resetWidgetState()
    try {
      seedActiveBindingWithSummary(
        7,
        WidgetSummaryResponse(
          trustState = "provisional",
          sourceState = "cloud-confirmed",
          degradedReasons = listOf("push-token-missing"),
          entryUrl = "./#/projects",
        ),
      )
      val repository = NanoflowWidgetRepository(context, store)
      assertFalse(repository.shouldBootstrap(7))
      val launchUri = repository.buildLaunchUri(7, NanoFlowEntrySource.WIDGET, NanoFlowLaunchIntent.OPEN_WORKSPACE)
      assertEquals("/projects", launchUri.fragment)

      repository.rememberPushToken("synthetic-replacement-push-token")
      assertFalse(repository.shouldBootstrap(7))
    } finally {
      resetWidgetState()
    }
  }

  @Test fun `pending push token is sent with summary and acknowledged after server registration`(): Unit = runBlocking {
    resetWidgetState()
    try {
      seedActiveBindingWithSummary(7)
      val repository = NanoflowWidgetRepository(context, store)
      assertTrue(repository.rememberPushToken("synthetic-replacement-push-token"))
      var requestBody = ""
      val serverSummary = WidgetSummaryResponse(
        trustState = "verified",
        sourceState = "cloud-confirmed",
        entryUrl = "./#/projects",
        summaryVersion = "synthetic-version",
        pushTokenStatus = "registered",
        pushTokenRetryable = false,
        pushTokenAcceptedAt = "2026-12-27T10:00:00Z",
      )
      val syncingRepository = NanoflowWidgetRepository(
        context = context,
        store = store,
        summaryTransport = { _, _, body ->
          requestBody = body
          NanoflowWidgetRepository.HttpResponse(
            200,
            Json.encodeToString(WidgetSummaryResponse.serializer(), serverSummary),
          )
        },
      )

      val ticket = assertNotNull(syncingRepository.refreshWidget(7))

      assertFalse(ticket.retryRequired)
      assertEquals(
        "synthetic-replacement-push-token",
        Json.parseToJsonElement(requestBody).jsonObject["pushToken"]?.jsonPrimitive?.content,
      )
      assertNull(store.readPendingPushToken())
      assertEquals("synthetic-replacement-push-token", store.readRegisteredPushToken())
    } finally {
      resetWidgetState()
    }
  }

  @Test fun `unregistered pending token keeps the summary ticket retryable`(): Unit = runBlocking {
    resetWidgetState()
    try {
      seedActiveBindingWithSummary(7)
      assertTrue(NanoflowWidgetRepository(context, store).rememberPushToken("synthetic-replacement-push-token"))
      val serverSummary = WidgetSummaryResponse(
        trustState = "provisional",
        sourceState = "cloud-confirmed",
        entryUrl = "./#/projects",
        summaryVersion = "synthetic-version",
        pushTokenStatus = "retryable-failure",
        pushTokenRetryable = true,
      )
      val syncingRepository = NanoflowWidgetRepository(
        context = context,
        store = store,
        summaryTransport = { _, _, _ ->
          NanoflowWidgetRepository.HttpResponse(
            200,
            Json.encodeToString(WidgetSummaryResponse.serializer(), serverSummary),
          )
        },
      )

      val ticket = assertNotNull(syncingRepository.refreshWidget(7))

      assertTrue(ticket.retryRequired)
      assertEquals("synthetic-replacement-push-token", store.readPendingPushToken())
    } finally {
      resetWidgetState()
    }
  }

  @Test fun `a 5xx summary keeps a pending token ticket retryable even without push metadata`(): Unit = runBlocking {
    resetWidgetState()
    try {
      seedActiveBindingWithSummary(7)
      assertTrue(NanoflowWidgetRepository(context, store).rememberPushToken("synthetic-replacement-push-token"))
      val syncingRepository = NanoflowWidgetRepository(
        context = context,
        store = store,
        summaryTransport = { _, _, _ ->
          NanoflowWidgetRepository.HttpResponse(
            503,
            Json.encodeToString(
              WidgetSummaryResponse.serializer(),
              WidgetSummaryResponse(error = "temporary failure", code = "WIDGET_TEMPORARILY_UNAVAILABLE"),
            ),
          )
        },
      )

      val ticket = assertNotNull(syncingRepository.refreshWidget(7))

      assertTrue(ticket.retryRequired)
      assertEquals("synthetic-replacement-push-token", store.readPendingPushToken())
    } finally {
      resetWidgetState()
    }
  }

  @Test fun `failed summaries retain the cache and retry without a pending push token`(): Unit = runBlocking {
    resetWidgetState()
    try {
      seedActiveBindingWithSummary(7, WidgetSummaryResponse(
        trustState = "trusted",
        sourceState = "cloud-confirmed",
        summaryVersion = "cached-version",
      ))
      val responses = ArrayDeque(listOf(
        NanoflowWidgetRepository.HttpResponse(503, """{"sourceState":"cloud-confirmed","trustState":"trusted","code":"WIDGET_TEMPORARILY_UNAVAILABLE"}"""),
        NanoflowWidgetRepository.HttpResponse(200, "invalid JSON"),
        NanoflowWidgetRepository.HttpResponse(200, "{}"),
        NanoflowWidgetRepository.HttpResponse(200, """{"sourceState":"cloud-confirmed","trustState":"verified"}"""),
        NanoflowWidgetRepository.HttpResponse(200, """{"sourceState":"cloud-confirmed","trustState":"untrusted","summaryVersion":"older-version","degradedReasons":["summary-version-regressed"]}"""),
        NanoflowWidgetRepository.HttpResponse(200, """{"sourceState":"cloud-confirmed","trustState":"trusted","summaryVersion":"fresh-version"}"""),
      ))
      val repository = NanoflowWidgetRepository(context, store, summaryTransport = { _, _, _ -> responses.removeFirst() })

      assertNull(store.readPendingPushToken())
      repeat(5) {
        val ticket = assertNotNull(repository.refreshWidget(7))
        assertTrue(ticket.retryRequired)
        assertEquals(NanoflowWidgetTargetSettlementQuality.DEGRADED, ticket.completionQuality)
        assertEquals("cached-version", store.readSummary(7)?.summaryVersion)
      }
      val recovered = assertNotNull(repository.refreshWidget(7))
      assertFalse(recovered.retryRequired)
      assertEquals(NanoflowWidgetTargetSettlementQuality.AUTHORITATIVE, recovered.completionQuality)
      assertEquals("fresh-version", store.readSummary(7)?.summaryVersion)
    } finally {
      resetWidgetState()
    }
  }

  @Test fun `limited refresh stays retryable on cached and new instances without bypassing shared backoff`(): Unit = runBlocking {
    resetWidgetState()
    try {
      seedActiveBindingWithSummary(7)
      seedActiveBindingWithSummary(8, summary = null)
      var requests = 0
      val repository = NanoflowWidgetRepository(context, store, summaryTransport = { _, _, _ ->
        requests++
        NanoflowWidgetRepository.HttpResponse(429, """{"code":"RATE_LIMITED","retryAfterSeconds":60}""")
      })

      assertTrue(assertNotNull(repository.refreshWidget(7)).retryRequired)
      assertTrue(assertNotNull(repository.refreshWidget(7)).retryRequired)
      assertNull(store.readSummary(8))
      assertTrue(assertNotNull(repository.refreshWidget(8)).retryRequired)
      assertEquals(1, requests)
    } finally {
      resetWidgetState()
    }
  }

  @Test fun `a non-2xx terminal push rejection does not schedule a retry loop`(): Unit = runBlocking {
    resetWidgetState()
    try {
      val waitingTask = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"
      val commandCenter = WidgetCommandCenterSummary(
        mainTaskId = waitingTask,
        focusedTaskId = waitingTask,
        backupCount = 2,
        slots = listOf(WidgetCommandCenterSlot(
          taskId = waitingTask,
          title = "Waiting task",
          waitMinutes = 15,
          waitEndAt = "2030-01-01T00:15:00Z",
          waitExpired = true,
          focusStatus = "suspended_waiting",
          isMain = true,
          valid = true,
        )),
      )
      seedActiveBindingWithSummary(7, WidgetSummaryResponse(
        trustState = "trusted",
        sourceState = "cloud-confirmed",
        entryUrl = "./#/projects",
        summaryVersion = "cached-wait-version",
        focus = WidgetFocusSummary(active = true, valid = true, taskId = waitingTask),
        commandCenter = commandCenter,
      ))
      assertEquals(commandCenter, assertNotNull(store.readSummary(7)).commandCenter)
      assertTrue(NanoflowWidgetRepository(context, store).rememberPushToken("synthetic-replacement-push-token"))
      val syncingRepository = NanoflowWidgetRepository(
        context = context,
        store = store,
        summaryTransport = { _, _, _ ->
          NanoflowWidgetRepository.HttpResponse(
            503,
            Json.encodeToString(
              WidgetSummaryResponse.serializer(),
              WidgetSummaryResponse(
                trustState = "provisional",
                sourceState = "cloud-confirmed",
                code = "WIDGET_REFRESH_DISABLED",
                pushTokenStatus = "rejected",
                pushTokenRetryable = false,
              ),
            ),
          )
        },
      )

      val ticket = assertNotNull(syncingRepository.refreshWidget(7))

      assertFalse(ticket.retryRequired)
      val retained = assertNotNull(store.readSummary(7))
      assertEquals("WIDGET_REFRESH_DISABLED", retained.code)
      assertEquals(commandCenter, retained.commandCenter)
      assertEquals("synthetic-replacement-push-token", store.readPendingPushToken())
      assertFalse(syncingRepository.shouldBootstrap(7))
    } finally {
      resetWidgetState()
    }
  }

  @Test fun `display-disabled push capability keeps the pending token without a retry loop`(): Unit = runBlocking {
    resetWidgetState()
    try {
      seedActiveBindingWithSummary(7)
      assertTrue(NanoflowWidgetRepository(context, store).rememberPushToken("synthetic-replacement-push-token"))
      val serverSummary = WidgetSummaryResponse(
        trustState = "provisional",
        sourceState = "cloud-confirmed",
        entryUrl = "./#/projects",
        summaryVersion = "synthetic-version",
        pushTokenStatus = "rejected",
        pushTokenRetryable = false,
      )
      val syncingRepository = NanoflowWidgetRepository(
        context = context,
        store = store,
        summaryTransport = { _, _, _ ->
          NanoflowWidgetRepository.HttpResponse(
            200,
            Json.encodeToString(WidgetSummaryResponse.serializer(), serverSummary),
          )
        },
      )

      val ticket = assertNotNull(syncingRepository.refreshWidget(7))

      assertFalse(ticket.retryRequired)
      assertEquals("synthetic-replacement-push-token", store.readPendingPushToken())
      assertFalse(syncingRepository.shouldBootstrap(7))
    } finally {
      resetWidgetState()
    }
  }

  @Test fun `inactive instance keeps its setup state until registration commits`(): Unit = runBlocking {
    resetWidgetState()
    try {
      seedActiveBindingWithSummary(7)
      val repository = NanoflowWidgetRepository(context, store)
      val originalInstance = assertNotNull(store.readInstanceId(7))
      val inactive = WidgetSummaryResponse(trustState = "auth-required", code = "INSTANCE_NOT_ACTIVE")
      val refresh = store.beginAuthoritativeRefresh(7)
      assertNotNull(store.commitAuthoritativeRefresh(
        refresh.ticket,
        NanoflowWidgetAuthoritativeRefreshCommit(summary = inactive, clearWidgetContext = true),
      ))

      assertEquals(inactive, repository.refreshSummary(7))
      assertNull(store.readInstanceId(7))
      assertTrue(repository.shouldBootstrap(7))

      // Launcher and bootstrap preparation may allocate an instance before registration.
      val replacement = store.ensureInstanceId(7)
      assertNotEquals(originalInstance, replacement)
      val ticket = assertNotNull(repository.refreshWidget(7))
      assertEquals(NanoflowWidgetTargetSettlementQuality.DEGRADED, ticket.completionQuality)
      assertEquals(replacement, store.readInstanceId(7))
      assertEquals(inactive, store.readSummary(7))
      assertNull(repository.readFocusSessionPage(7) { _, _, _ ->
        error("Rejected instance must not request a Focus page")
      })
      assertNull(store.readFocusPickerScope(7))

      seedActiveBindingWithSummary(7)
      assertNotNull(store.readInstanceId(7))
      assertFalse(ticket.isCurrent())
      assertNotNull(store.readFocusPickerScope(7))
      assertFalse(repository.shouldBootstrap(7))
      assertEquals("cloud-confirmed", store.beginAuthoritativeRefresh(7).summary?.sourceState)
    } finally {
      resetWidgetState()
    }
  }

  @Test fun `binding rejection invalidates an already issued focus hint render ticket`(): Unit = runBlocking {
    resetWidgetState()
    try {
      seedActiveBindingWithSummary(7)
      val focusHintTicket = assertNotNull(store.issueFocusHintRenderTicket(7))
      val refresh = store.beginAuthoritativeRefresh(7)
      val setup = WidgetSummaryResponse(trustState = "auth-required", code = "TOKEN_EXPIRED")
      assertNotNull(store.commitAuthoritativeRefresh(
        refresh.ticket,
        NanoflowWidgetAuthoritativeRefreshCommit(summary = setup, clearBinding = true),
      ))
      assertFalse(focusHintTicket.commitIfCurrent { error("Retired binding rendered a Focus hint") })
      assertEquals(setup, store.readSummary(7))
      assertEquals(setup, NanoflowWidgetRepository(context, store).refreshSummary(7))
    } finally {
      resetWidgetState()
    }
  }

  @Test fun `secure binding clear failure preserves the setup summary in the invalidated epoch`(): Unit = runBlocking {
    resetWidgetState()
    try {
      seedActiveBindingWithSummary(7)
      val unavailableSecureStorage = object : SharedPreferences by securePreferences {
        override fun edit(): SharedPreferences.Editor {
          val delegate = securePreferences.edit()
          return object : SharedPreferences.Editor by delegate {
            override fun remove(key: String?): SharedPreferences.Editor = apply { delegate.remove(key) }
            override fun commit(): Boolean = false
          }
        }
      }
      val failingStore = NanoflowWidgetStore(context, unavailableSecureStorage)
      val refresh = failingStore.beginAuthoritativeRefresh(7)
      val setup = WidgetSummaryResponse(trustState = "auth-required", code = "TOKEN_EXPIRED")
      assertFailsWith<IllegalStateException> {
        failingStore.commitAuthoritativeRefresh(
          refresh.ticket,
          NanoflowWidgetAuthoritativeRefreshCommit(summary = setup, clearBinding = true),
        )
      }
      assertEquals(setup, store.readSummary(7))
      assertNull(store.readFocusPickerScope(7))
    } finally {
      resetWidgetState()
    }
  }

  @Test fun `stale focus picker actions cannot use setup or absent summaries`(): Unit = runBlocking {
    resetWidgetState()
    try {
      seedActiveBindingWithSummary(
        7,
        WidgetSummaryResponse(trustState = "auth-required", code = "WIDGET_BOOTSTRAP_REQUIRED"),
      )
      store.ensureInstanceId(8)
      val repository = NanoflowWidgetRepository(context, store)
      for (id in listOf(7, 8)) {
        assertNull(repository.readFocusSessionPage(id) { _, _, _ ->
          fail("Widget $id without an eligible summary requested a Focus page")
        })
      }
    } finally {
      resetWidgetState()
    }
  }

  @Test fun `focus picker reports a safe reason code for a rejected page request`(): Unit = runBlocking {
    resetWidgetState()
    ShadowLog.clear()
    try {
      seedActiveBindingWithSummary(7)
      val repository = NanoflowWidgetRepository(context, store)
      assertNull(repository.readFocusSessionPage(7) { _, _, _ -> 503 to "must-not-be-logged" })
      val event = ShadowLog.getLogsForTag("NanoFlowWidget").mapNotNull { log ->
        runCatching { Json.parseToJsonElement(log.msg).jsonObject }.getOrNull()
      }.single { it["event"]?.jsonPrimitive?.contentOrNull == "widget_focus_picker_read_failed" }
      assertEquals("http-error", event["reason"]?.jsonPrimitive?.content)
      assertEquals(503, event["statusCode"]?.jsonPrimitive?.int)
      assertFalse(event.toString().contains("must-not-be-logged"))
    } finally {
      ShadowLog.clear()
      resetWidgetState()
    }
  }

  @Test fun `focus picker sends explicit first page cursor and preserves the widget summary`(): Unit = runBlocking {
    resetWidgetState()
    try {
      seedActiveBindingWithSummary(7)
      val instance = assertNotNull(store.readInstanceId(7))
      val summary = store.readSummary(7)
      val session = "22222222-2222-4222-8222-222222222222"
      val repository = NanoflowWidgetRepository(context, store)
      val page = repository.readFocusSessionPage(7) { url, token, body ->
        assertEquals("${testWidgetSupabaseUrl()}/functions/v1/widget-summary", url)
        assertTrue(token == "synthetic-widget-token")
        val request = Json.parseToJsonElement(body).jsonObject
        assertEquals(JsonPrimitive(instance), request["instanceId"])
        assertEquals(JsonPrimitive("7"), request["hostInstanceId"])
        assertEquals(JsonNull, request["focusSessionListAfter"])
        assertFalse("focusSessionId" in request)
        200 to """{"focusSessionList":{"sessions":[{"id":"$session","startedAt":"2026-12-25T00:00:00Z","updatedAt":"2026-12-25T01:00:00+00:00"}],"nextAfter":null}}"""
      }
      assertEquals(session, assertNotNull(page).sessions.single().id)
      assertNull(page.nextAfter)
      assertEquals(summary, store.readSummary(7))
    } finally {
      resetWidgetState()
    }
  }

  @Test fun `focus picker discards a reply when the instance changes during the request`(): Unit = runBlocking {
    resetWidgetState()
    try {
      seedActiveBindingWithSummary(7)
      val repository = NanoflowWidgetRepository(context, store)
      val page = repository.readFocusSessionPage(7) { _, _, _ ->
        store.persistInstanceId(7, "33333333-3333-4333-8333-333333333333")
        200 to """{"focusSessionList":{"sessions":[],"nextAfter":null}}"""
      }
      assertNull(page)
    } finally {
      resetWidgetState()
    }
  }

  @Test fun `focus selection survives repository reload and closed session requires another choice`(): Unit = runBlocking {
    resetWidgetState()
    try {
      val previous = "11111111-1111-4111-8111-111111111111"
      val selected = "22222222-2222-4222-8222-222222222222"
      seedActiveBindingWithSummary(7, WidgetSummaryResponse(
        trustState = "verified", sourceState = "cloud-confirmed", entryUrl = "./#/projects",
        focus = WidgetFocusSummary(active = true, valid = true, focusSessionId = previous),
        blackBox = WidgetBlackBoxSummary(pendingCount = 2),
      ))
      val stale = store.beginAuthoritativeRefresh(7)
      val repository = NanoflowWidgetRepository(context, store)
      val page = assertNotNull(repository.readFocusSessionPage(7) { _, _, _ ->
        200 to """{"focusSessionList":{"sessions":[{"id":"$selected","startedAt":"2026-12-25T00:00:00Z","updatedAt":"2026-12-25T01:00:00Z"}],"nextAfter":null}}"""
      })
      assertEquals(WidgetFocusPickerSelectionResult.UNAVAILABLE, repository.selectFocusSession(page, previous))
      val replay = NanoflowWidgetReplayEvent(
        eventId = "pending-old-focus", operationId = "pending-old-focus-operation", kind = "focus-action",
        appWidgetId = 7, appWidgetInstanceId = page.scope.instanceId, focusSessionId = previous,
        ownerDeviceId = page.scope.binding.deviceId, bindingGeneration = page.scope.binding.bindingGeneration,
        focusAction = "wait-preset", status = "failed", createdAtMs = 1, updatedAtMs = 1,
      )
      store.persistDurableReplayEvent(replay)
      assertEquals(WidgetFocusPickerSelectionResult.REPLAY_UNCONFIRMED, repository.selectFocusSession(page, selected))
      assertTrue(stale.ticket.isCurrent())
      assertEquals(previous, store.readSummaryForAuthoritativeRender(7)?.focus?.focusSessionId)
      assertEquals(replay, store.readDurableReplayEvents().single())
      context.widgetDataStore.edit { it.remove(stringPreferencesKey("replay.durableEvents")) }
      context.widgetDataStore.edit { it[pendingFocusMutationActionKey(7)] = "wait" }
      assertEquals(WidgetFocusPickerSelectionResult.REPLAY_UNCONFIRMED, repository.selectFocusSession(page, selected))
      assertEquals("wait", context.widgetDataStore.data.first()[pendingFocusMutationActionKey(7)])
      context.widgetDataStore.edit { it.remove(pendingFocusMutationActionKey(7)) }
      val journalKey = stringPreferencesKey("replay.durableEvents")
      context.widgetDataStore.edit { it[journalKey] = "{broken" }
      assertEquals(WidgetFocusPickerSelectionResult.REPLAY_UNCONFIRMED, repository.selectFocusSession(page, selected))
      assertEquals("{broken", context.widgetDataStore.data.first()[journalKey])
      context.widgetDataStore.edit { it.remove(journalKey) }
      assertEquals(WidgetFocusPickerSelectionResult.SELECTED, repository.selectFocusSession(page, selected))
      assertFalse(stale.ticket.isCurrent())

      val reloaded = NanoflowWidgetStore(context, securePreferences)
      val refresh = reloaded.beginAuthoritativeRefresh(7)
      assertEquals(selected, refresh.requestedFocusSession(0L))
      assertNull(refresh.summary?.focus?.focusSessionId)
      assertEquals(2, refresh.summary?.blackBox?.pendingCount)
      assertEquals("", refresh.summary?.entryUrl)

      val closed = WidgetSummaryResponse(
        sourceState = "cloud-confirmed", degradedReasons = listOf("selected-focus-session-unavailable"),
      )
      assertTrue(closed.reportsExplicitFocusSelectionUnavailable())
      assertNotNull(reloaded.commitAuthoritativeRefresh(refresh.ticket, NanoflowWidgetAuthoritativeRefreshCommit(
        summary = closed, clearFocusSelection = refresh.focusSelection,
      )))
      val needsSelection = reloaded.beginAuthoritativeRefresh(7)
      assertNotNull(needsSelection.focusSelection)
      assertNull(needsSelection.requestedFocusSession(0L))
      assertFalse(WidgetSummaryResponse(focus = WidgetFocusSummary(active = true, focusSessionId = previous))
        .forWidgetFocusSelection(needsSelection.focusSelection).focus.active)

      store.persistInstanceId(7, "33333333-3333-4333-8333-333333333333")
      assertNull(reloaded.readFocusSelection(7))
      assertEquals(WidgetFocusPickerSelectionResult.UNAVAILABLE, repository.selectFocusSession(page, selected))
    } finally {
      resetWidgetState()
    }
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
      assertFalse(repository.promoteFocusSecondaryTask(7, "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"))
      assertFalse(repository.completeFrontFocusTask(7, "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"))
      assertFalse(repository.suspendFrontFocusTask(7, "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", 5))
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

  @Test
  fun `a newer owned Focus hint fences an already issued summary refresh`() = runBlocking {
    resetWidgetState()
    try {
      val device = seedActiveBindingWithSummary(7)
      val older = NanoflowWidgetFocusHint(
        true, "11111111-1111-4111-8111-111111111111", 100, "focus-1", device.deviceId, 3,
      )
      assertEquals(NanoflowWidgetFocusHintDecision.APPLIED, store.persistPendingFocusActiveHint(7, older))
      val first = store.beginAuthoritativeRefresh(7)
      assertEquals(older, first.focusHint?.hint)

      val newer = older.copy(sessionId = "22222222-2222-4222-8222-222222222222", revisionMicros = 101, eventId = "focus-2")
      assertEquals(NanoflowWidgetFocusHintDecision.APPLIED, store.persistPendingFocusActiveHint(7, newer))
      assertNull(store.commitAuthoritativeRefresh(first.ticket, NanoflowWidgetAuthoritativeRefreshCommit(
        summary = WidgetSummaryResponse(entryUrl = "stale"),
      )))
      assertEquals("./#/projects", store.readSummary(7)?.entryUrl)

      val second = store.beginAuthoritativeRefresh(7)
      assertEquals(newer, second.focusHint?.hint)
      assertEquals(NanoflowWidgetFocusHintDecision.REPLAY, store.persistPendingFocusActiveHint(7, newer))
      assertTrue(second.ticket.isCurrent())
    } finally {
      resetWidgetState()
    }
  }

}
