package app.nanoflow.host

import android.app.Application
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.os.Looper
import android.security.keystore.KeyGenParameterSpec
import android.widget.RemoteViews
import androidx.datastore.preferences.core.edit
import androidx.work.Configuration
import androidx.work.ListenableWorker
import androidx.work.Worker
import androidx.work.WorkInfo
import androidx.work.WorkManager
import androidx.work.WorkerFactory
import androidx.work.await
import androidx.work.WorkerParameters
import androidx.work.testing.WorkManagerTestInitHelper
import java.io.InputStream
import java.io.OutputStream
import java.lang.reflect.Field
import java.security.Key
import java.security.KeyStoreSpi
import java.security.Provider
import java.security.SecureRandom
import java.security.Security
import java.security.cert.Certificate
import java.security.spec.AlgorithmParameterSpec
import java.util.Collections
import java.util.Date
import java.util.Enumeration
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import javax.crypto.KeyGeneratorSpi
import javax.crypto.SecretKey
import javax.crypto.spec.SecretKeySpec
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertIs
import kotlin.test.assertNotNull
import kotlin.test.assertTrue
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.coroutines.withTimeoutOrNull
import org.junit.After
import org.junit.Before
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows
import org.robolectric.annotation.Config

/**
 * Integration coverage for the Android selection/navigation boundary.
 *
 * WorkManager uses a test WorkerFactory that replaces the replay worker with a no-network Worker,
 * and the explicit recovery hook throws before HTTP. These tests therefore verify local production
 * component composition and real Receiver completion, not a cloud end-to-end flow.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class NanoflowWidgetSelectionNavigationIntegrationTest {
  private val context: Context = (androidx.test.core.app.ApplicationProvider.getApplicationContext<Application>())
  private val appWidgetId = 741
  private val installationId = "00000000-0000-4000-8000-000000000701"
  private val deviceId = "00000000-0000-4000-8000-000000000702"
  private val instanceId = "00000000-0000-4000-8000-000000000703"
  private var workManagerInitialized = false
  private var workerExecutor: ExecutorService? = null
  private var originalAndroidKeyStoreProvider: Provider? = null
  private var originalAndroidKeyStoreProviderPosition = -1
  private lateinit var store: NanoflowWidgetStore

  @Before
  fun setUp() = runBlocking {
    resetTestSeams()
    try {
      installFakeAndroidKeyStore()
      runCatching { NanoflowWidgetStore(context).clearBindingState(clearPendingPushToken = true) }
      context.widgetDataStore.edit { it.clear() }
      NanoflowWidgetReplayArchiveStore(context).clearForTest()
      store = NanoflowWidgetStore(context)
      val executor = Executors.newSingleThreadExecutor()
      workerExecutor = executor
      val configuration = Configuration.Builder()
        .setExecutor(executor)
        .setTaskExecutor(executor)
        .setWorkerFactory(SelectionTestWorkerFactory())
        .build()
      WorkManagerTestInitHelper.initializeTestWorkManager(context, configuration)
      workManagerInitialized = true
    } catch (error: Throwable) {
      try {
        cleanupLocalTestState()
      } finally {
        resetTestSeams()
        restoreAndroidKeyStore()
      }
      throw error
    }
  }

  @After
  fun tearDown() = runBlocking {
    try {
      resetTestSeams()
      cleanupLocalTestState()
    } finally {
      resetTestSeams()
      restoreAndroidKeyStore()
    }
  }

  @Test
  fun `four slot fill-in reaches receiver stable id and old index resolves reordered cache target`() = runBlocking {
    seedBoundSummary(
      order = listOf("task-a", "task-b", "task-c"),
      focusTaskId = "task-a",
    )
    val repository = NanoflowWidgetRepository(context)
    val factory = NanoflowWidgetActionFactory(
      context = context,
      appWidgetId = appWidgetId,
      listKind = NanoflowWidgetActionFactory.LIST_KIND_TABS,
    )

    factory.onCreate()
    factory.onDataSetChanged()
    assertEquals(4, factory.count)

    val fillInIntent = clickFillInIntent(factory.getViewAt(1))
    assertEquals(NanoflowWidgetActionFactory.ITEM_TYPE_TAB, fillInIntent.getStringExtra(NanoflowWidgetReceiver.EXTRA_ITEM_TYPE))
    assertEquals(1, fillInIntent.getIntExtra(NanoflowWidgetReceiver.EXTRA_TASK_INDEX, -1))
    assertEquals("task-b", fillInIntent.getStringExtra(NanoflowWidgetReceiver.EXTRA_TASK_ID))

    val captured = CompletableDeferred<NanoflowWidgetReplayEvent>()
    class StopBeforeHttp : RuntimeException("HTTP_PRE_BOUNDARY")
    NanoflowWidgetDurableReplayCoordinator.focusReplayHookForTest = { event ->
      captured.complete(event)
      throw StopBeforeHttp()
    }

    val lockHeld = CompletableDeferred<Unit>()
    val releaseLock = CompletableDeferred<Unit>()
    val lockJob = launch(Dispatchers.Default) {
      NanoflowWidgetDurableReplayCoordinator.withReplayMutexForTest {
        lockHeld.complete(Unit)
        releaseLock.await()
      }
    }

    var originalPendingResult: BroadcastReceiver.PendingResult? = null
    val persisted = try {
      withTimeout(5_000) { lockHeld.await() }
      val templatePendingIntent = NanoflowWidgetReceiver.actionListClickTemplatePendingIntent(context, appWidgetId)
      // Dispatch the real mutable PendingIntent template. The manifest receiver observes the
      // merged fill-in extras; the test WorkerFactory keeps all background replay network-free.
      templatePendingIntent.send(context, 0, fillInIntent)
      Shadows.shadowOf(Looper.getMainLooper()).idle()

      val applicationShadow = Shadows.shadowOf(context as Application)
      val wrapperReceivers = applicationShadow.registeredReceivers.map { wrapper -> wrapper.broadcastReceiver }
      val receiver = assertNotNull(
        wrapperReceivers.firstOrNull { receiver ->
          receiver.javaClass.name == NanoflowWidgetReceiver::class.java.name
        },
        "The manifest production receiver must own the merged PendingIntent broadcast; observed=" +
          wrapperReceivers.joinToString { receiver -> receiver.javaClass.name },
      )
      val receiverShadow = Shadows.shadowOf(receiver)
      assertTrue(receiverShadow.wentAsync(), "Receiver selection path must use goAsync")
      val pendingResultForTest = assertNotNull(receiverShadow.originalPendingResult)
      originalPendingResult = pendingResultForTest

      val event = withTimeout(5_000) {
        var match: NanoflowWidgetReplayEvent? = null
        while (match == null) {
          match = store.readDurableReplayEvents().singleOrNull { candidate ->
            candidate.kind == "focus-action" &&
              candidate.focusAction == "promote-secondary" &&
              candidate.taskId == "task-b"
          }
          if (match == null) {
            Shadows.shadowOf(Looper.getMainLooper()).idle()
            delay(10)
          }
        }
        match
      }
      assertEquals(1, event.targetIndex, "The four-slot index must survive fill-in merging")

      val uniqueWorkName = NanoflowWidgetFocusReplayWorker.uniqueWorkName(deviceId, 4)
      val workManager = WorkManager.getInstance(context.applicationContext)
      val testDriver = assertNotNull(
        WorkManagerTestInitHelper.getTestDriver(context.applicationContext),
        "WorkManager TestDriver must be available for the no-network worker fixture",
      )
      withTimeout(5_000) {
        while (!pendingResultForTest.finishedForTest()) {
          val states = workManager.getWorkInfosForUniqueWork(uniqueWorkName).get(1, TimeUnit.SECONDS)
          states.filter { info -> info.state == WorkInfo.State.ENQUEUED }
            .forEach { info -> testDriver.setAllConstraintsMet(info.id) }
          Shadows.shadowOf(Looper.getMainLooper()).idle()
          delay(10)
        }
      }
      event
    } finally {
      // If an assertion fails before completion is observed, keep replayMutex held while waiting
      // for the Receiver's real finish. If it still cannot be proven, remove this test binding
      // before releasing the mutex so a late foreground recovery cannot reach HTTP.
      val pendingResult = originalPendingResult
      if (pendingResult != null && !pendingResult.finishedForTest()) {
        withTimeoutOrNull(5_000) {
          while (!pendingResult.finishedForTest()) {
            Shadows.shadowOf(Looper.getMainLooper()).idle()
            delay(10)
          }
        }
      }
      if (pendingResult?.finishedForTest() != true) {
        runCatching { store.clearBindingState(clearPendingPushToken = true) }
      }
      releaseLock.complete(Unit)
      lockJob.join()
    }

    val stop = assertFailsWith<StopBeforeHttp> {
      NanoflowWidgetDurableReplayCoordinator.recoverFocusAction(context, persisted.eventId)
    }
    assertEquals("HTTP_PRE_BOUNDARY", stop.message)
    val capturedEvent = withTimeout(2_000) { captured.await() }
    assertEquals(persisted.eventId, capturedEvent.eventId)
    assertEquals("task-b", capturedEvent.taskId)
    assertEquals(1, capturedEvent.targetIndex)
    assertEquals(
      "failed",
      awaitDurableEvent(persisted.eventId).status,
      "The recovery hook must stop before any HTTP request",
    )
    val capturedTaskId = assertNotNull(capturedEvent.taskId)
    val capturedTaskIndex = assertNotNull(capturedEvent.targetIndex)
    val promoted = repository.applyOptimisticFocusPromotion(appWidgetId, "task-b")
    assertIs<WidgetOptimisticResult.Committed<WidgetFocusOptimisticSnapshot>>(promoted)
    val reordered = assertNotNull(store.readSummary(appWidgetId))
    assertEquals(
      listOf("task-b", "task-a", "task-c"),
      visibleTaskIds(reordered),
      "The selected stable task must become slot one in cached production state",
    )

    // The click still carries the old slot index (1); the reordered cache now has task-a there.
    // Production navigation must resolve by stable task ID and open task-b, not the new occupant.

    val launchUri = repository.buildLaunchUri(
      appWidgetId = appWidgetId,
      preferredEntrySource = NanoFlowEntrySource.WIDGET,
      launchIntent = NanoFlowLaunchIntent.OPEN_WORKSPACE,
      requestedTaskIndex = capturedTaskIndex,
      requestedTaskId = capturedTaskId,
    )
    assertEquals(
      "/projects/project-b/task/task-b?entry=widget&intent=open-workspace",
      launchUri.fragment,
    )
    assertTrue(launchUri.toString().startsWith(BuildConfig.NANOFLOW_WEB_ORIGIN.trimEnd('/')))
  }

  @Test
  fun `rapid A B A selections stay FIFO and suppress stale publications`() = runBlocking {
    seedBoundSummary(
      order = listOf("task-b", "task-a", "task-c"),
      focusTaskId = "task-b",
    )
    val repository = NanoflowWidgetRepository(context)
    val coordinator = NanoflowWidgetFocusMutationCoordinator<String>(
      scope = this,
      processingContext = kotlin.coroutines.EmptyCoroutineContext,
      deliveryContext = kotlin.coroutines.EmptyCoroutineContext,
    )
    val firstApplied = CompletableDeferred<Unit>()
    val releaseFirst = CompletableDeferred<Unit>()
    val deliveries = Channel<String>(Channel.UNLIMITED)
    val finishes = Channel<Int>(Channel.UNLIMITED)

    fun submitSelection(sequence: Int, taskId: String, targetIndex: Int, gate: suspend () -> Unit = {}) {
      val operationId = "00000000-0000-4000-8000-${sequence.toString().padStart(12, '0')}"
      coordinator.submit(
        appWidgetId = appWidgetId,
        mutationId = NanoflowWidgetFocusMutationProcessCoordinator.MutationIdentity(
          action = "promote-secondary",
          taskId = taskId,
          value = 1,
          operationId = operationId,
          targetIndex = targetIndex,
        ),
        mutate = { generation ->
          val promoted = repository.applyOptimisticFocusPromotion(appWidgetId, taskId)
          assertIs<WidgetOptimisticResult.Committed<WidgetFocusOptimisticSnapshot>>(promoted)
          gate()
          "$sequence:$taskId:${generation.isCurrent()}"
        },
        deliver = { deliveries.trySend(it).getOrThrow() },
        finish = { finishes.trySend(sequence).getOrThrow() },
      )
    }

    submitSelection(1, "task-a", targetIndex = 1) {
      firstApplied.complete(Unit)
      releaseFirst.await()
    }
    withTimeout(2_000) { firstApplied.await() }

    submitSelection(2, "task-b", targetIndex = 0)
    submitSelection(3, "task-a", targetIndex = 1)
    releaseFirst.complete(Unit)

    val finished = buildList {
      repeat(3) { add(withTimeout(2_000) { finishes.receive() }) }
    }
    assertEquals(listOf(1, 2, 3), finished, "Every receiver completion must run even when publication is stale")

    val published = mutableListOf<String>()
    while (true) {
      val result = deliveries.tryReceive()
      if (result.isFailure) break
      published += result.getOrThrow()
    }
    assertEquals(
      listOf("3:task-a:true"),
      published,
      "Only the latest A selection may publish; first A and middle B must be generation-suppressed",
    )

    val finalSummary = assertNotNull(store.readSummary(appWidgetId))
    assertEquals(listOf("task-a", "task-b", "task-c"), visibleTaskIds(finalSummary))
    val finalUrl = repository.resolveSelectedTaskEntryUrl(finalSummary, "task-a", 0)
    assertEquals(
      "./#/projects/project-a/task/task-a?entry=widget&intent=open-workspace",
      finalUrl,
    )
  }

  private suspend fun seedBoundSummary(
    order: List<String>,
    focusTaskId: String,
  ): WidgetSummaryResponse {
    seedTestBinding()

    val slots = order.mapIndexed { index, taskId ->
      WidgetCommandCenterSlot(
        position = index + 1,
        taskId = taskId,
        projectId = projectIdFor(taskId),
        title = titleFor(taskId),
        isMain = taskId == focusTaskId,
        isFocused = index == 0,
        valid = true,
      )
    }
    val summary = WidgetSummaryResponse(
      summaryVersion = "selection-navigation-integration",
      cloudUpdatedAt = "2026-12-17T00:00:00Z",
      freshnessState = "fresh",
      trustState = "trusted",
      sourceState = "cloud-confirmed",
      entryUrl = "./#/projects?entry=widget&intent=open-workspace",
      focus = WidgetFocusSummary(
        active = true,
        taskId = focusTaskId,
        projectId = projectIdFor(focusTaskId),
        title = titleFor(focusTaskId),
        isMaster = true,
        valid = true,
      ),
      commandCenter = WidgetCommandCenterSummary(
        slots = slots,
        mainTaskId = focusTaskId,
        focusedTaskId = order.first(),
        backupCount = 0,
      ),
    )
    commitSummary(summary)
    return summary
  }


  private suspend fun seedTestBinding() {
    store.seedWidgetBinding(
      payload = WidgetBootstrapPayload(
        widgetToken = "widget-selection-navigation-token",
        installationId = installationId,
        deviceId = deviceId,
        supabaseUrl = testWidgetSupabaseUrl(),
        bindingGeneration = 4,
        expiresAt = "2035-01-01T00:00:00Z",
        bootstrapNonce = "00000000-0000-4000-8000-000000000704",
        instanceId = instanceId,
        hostInstanceId = appWidgetId.toString(),
      ),
      acceptedPushToken = null,
    )
  }

  private suspend fun commitSummary(summary: WidgetSummaryResponse) {
    val start = store.beginAuthoritativeRefresh(appWidgetId)
    assertNotNull(
      store.commitAuthoritativeRefresh(
        start.ticket,
        NanoflowWidgetAuthoritativeRefreshCommit(summary = summary),
      ),
      "Authoritative summary must commit for the bound test widget",
    )
  }

  private fun visibleTaskIds(summary: WidgetSummaryResponse): List<String?> =
    summary.commandCenter.slots.sortedBy { it.position }.map { it.taskId }

  private fun projectIdFor(taskId: String): String = "project-${taskId.removePrefix("task-")}"

  private fun titleFor(taskId: String): String = "Task ${taskId.removePrefix("task-").uppercase()}"

  private suspend fun awaitDurableEvent(eventId: String): NanoflowWidgetReplayEvent =
    withTimeout(2_000) {
      var event: NanoflowWidgetReplayEvent? = null
      while (event == null) {
        event = store.readDurableReplayEvents().firstOrNull { it.eventId == eventId }
        if (event == null) delay(10)
      }
      event
    }

  private fun clickFillInIntent(views: RemoteViews): Intent {
    val actions = readFieldOrNull(views, "mActions") as? List<*> ?: emptyList<Any?>()
    val actionMatches = actions.mapNotNull { action ->
      if (action == null) return@mapNotNull null
      val responseFillIn = readFieldOrNull(action, "mResponse")
        ?.let { response -> readFieldOrNull(response, "mFillIntent") as? Intent }
      if (responseFillIn != null) return@mapNotNull responseFillIn
      val methodName = readFieldOrNull(action, "mMethodName") as? String
      if (methodName == "setOnClickFillInIntent") readFieldOrNull(action, "mValue") as? Intent else null
    }
    if (actionMatches.isNotEmpty()) {
      assertEquals(1, actionMatches.size, "A clickable tab RemoteViews must expose exactly one response fill-in intent")
      return actionMatches.single()
    }

    // API 35 can keep the intent in the root RemoteViews fill-in SparseArray before response binding.
    val storedIds = readFieldOrNull(views, "mFillInIntent") as? android.util.SparseArray<*>
    val storedMatches = buildList {
      if (storedIds != null) {
        for (index in 0 until storedIds.size()) {
          (storedIds.valueAt(index) as? Intent)?.let(::add)
        }
      }
    }
    assertEquals(1, storedMatches.size, "A clickable tab RemoteViews must expose exactly one stored fill-in intent")
    return storedMatches.single()
  }



  private fun BroadcastReceiver.PendingResult.finishedForTest(): Boolean =
    Shadows.shadowOf(this).future.isDone

  private fun readFieldOrNull(instance: Any, fieldName: String): Any? {
    var type: Class<*>? = instance.javaClass
    while (type != null) {
      try {
        val field: Field = type.getDeclaredField(fieldName)
        field.isAccessible = true
        return field.get(instance)
      } catch (_: NoSuchFieldException) {
        type = type.superclass
      }
    }
    return null
  }


  private suspend fun cleanupLocalTestState() {
    if (workManagerInitialized) {
      runCatching { WorkManagerTestInitHelper.closeWorkDatabase() }
      workManagerInitialized = false
    }
    runCatching { workerExecutor?.shutdownNow() }
    workerExecutor = null
    if (::store.isInitialized) {
      runCatching { store.clearBindingState(clearPendingPushToken = true) }
    }
    runCatching { context.widgetDataStore.edit { it.clear() } }
    runCatching { NanoflowWidgetReplayArchiveStore(context).clearForTest() }
  }

  private fun installFakeAndroidKeyStore() {
    TestAndroidKeyStoreState.keys.clear()
    val providers = Security.getProviders()
    val originalIndex = providers.indexOfFirst { it.name == ANDROID_KEYSTORE_PROVIDER }
    originalAndroidKeyStoreProvider = if (originalIndex >= 0) providers[originalIndex] else null
    originalAndroidKeyStoreProviderPosition = if (originalIndex >= 0) originalIndex + 1 else -1
    if (originalAndroidKeyStoreProvider is FakeAndroidKeyStoreProvider) {
      originalAndroidKeyStoreProvider = null
      originalAndroidKeyStoreProviderPosition = -1
    }
    Security.removeProvider(ANDROID_KEYSTORE_PROVIDER)
    check(Security.insertProviderAt(FakeAndroidKeyStoreProvider(), 1) == 1) {
      "Failed to install test AndroidKeyStore provider"
    }
  }

  private fun restoreAndroidKeyStore() {
    val current = Security.getProvider(ANDROID_KEYSTORE_PROVIDER)
    if (current is FakeAndroidKeyStoreProvider) {
      Security.removeProvider(ANDROID_KEYSTORE_PROVIDER)
    }
    val original = originalAndroidKeyStoreProvider
    if (original != null && Security.getProvider(ANDROID_KEYSTORE_PROVIDER) == null) {
      Security.insertProviderAt(original, originalAndroidKeyStoreProviderPosition.coerceAtLeast(1))
    }
    originalAndroidKeyStoreProvider = null
    originalAndroidKeyStoreProviderPosition = -1
    TestAndroidKeyStoreState.keys.clear()
  }

  private fun resetTestSeams() {
    NanoflowWidgetDurableReplayCoordinator.focusReplayHookForTest = null
    NanoflowWidgetDurableReplayCoordinator.storeFactoryForTest = null
    NanoflowWidgetDurableReplayCoordinator.gateEnqueueForTest = null
    NanoflowWidgetDurableReplayCoordinator.gateOptimisticPresentationHookForTest = null
    NanoflowWidgetFocusReplayWorker.storeFactoryForTest = null
    NanoflowWidgetFocusReplayWorker.continuationEnqueuerForTest = null
    NanoflowWidgetFocusReplayWorker.batchRunnerForTest = null
  }

  private class SelectionTestWorkerFactory : WorkerFactory() {
    override fun createWorker(
      appContext: Context,
      workerClassName: String,
      workerParameters: WorkerParameters,
    ): ListenableWorker? {
      if (workerClassName == NanoflowWidgetFocusReplayWorker::class.java.name) {
        return SelectionNoNetworkWorker(appContext, workerParameters)
      }
      return null
    }
  }

  private class SelectionNoNetworkWorker(
    appContext: Context,
    workerParameters: WorkerParameters,
  ) : Worker(appContext, workerParameters) {
    override fun doWork(): Result = Result.success()
  }

  private object TestAndroidKeyStoreState {
    val keys = ConcurrentHashMap<String, SecretKey>()
  }

  private class FakeAndroidKeyStoreProvider : Provider(
    ANDROID_KEYSTORE_PROVIDER,
    1.0,
    "In-memory AndroidKeyStore provider for Robolectric integration tests",
  ) {
    init {
      put("KeyStore.AndroidKeyStore", FakeAndroidKeyStoreSpi::class.java.name)
      put("KeyGenerator.AES", FakeAesKeyGeneratorSpi::class.java.name)
    }
  }

  class FakeAndroidKeyStoreSpi : KeyStoreSpi() {
    override fun engineGetKey(alias: String, password: CharArray?): Key? =
      TestAndroidKeyStoreState.keys[alias]

    override fun engineGetCertificateChain(alias: String): Array<Certificate>? = null

    override fun engineGetCertificate(alias: String): Certificate? = null

    override fun engineGetCreationDate(alias: String): Date? =
      TestAndroidKeyStoreState.keys[alias]?.let { Date() }

    override fun engineSetKeyEntry(
      alias: String,
      key: Key,
      password: CharArray?,
      chain: Array<Certificate>?,
    ) {
      if (key is SecretKey) TestAndroidKeyStoreState.keys[alias] = key
    }

    override fun engineSetKeyEntry(
      alias: String,
      key: ByteArray,
      chain: Array<Certificate>?,
    ) {
      TestAndroidKeyStoreState.keys[alias] = SecretKeySpec(key, "AES")
    }

    override fun engineSetCertificateEntry(alias: String, cert: Certificate) = Unit

    override fun engineDeleteEntry(alias: String) {
      TestAndroidKeyStoreState.keys.remove(alias)
    }

    override fun engineAliases(): Enumeration<String> =
      Collections.enumeration(TestAndroidKeyStoreState.keys.keys)

    override fun engineContainsAlias(alias: String): Boolean =
      TestAndroidKeyStoreState.keys.containsKey(alias)

    override fun engineSize(): Int = TestAndroidKeyStoreState.keys.size

    override fun engineIsKeyEntry(alias: String): Boolean =
      TestAndroidKeyStoreState.keys.containsKey(alias)

    override fun engineIsCertificateEntry(alias: String): Boolean = false

    override fun engineGetCertificateAlias(cert: Certificate): String? = null

    override fun engineStore(stream: OutputStream?, password: CharArray?) = Unit

    override fun engineLoad(stream: InputStream?, password: CharArray?) = Unit
  }

  class FakeAesKeyGeneratorSpi : KeyGeneratorSpi() {
    private var alias: String = ANDROID_KEYSTORE_MASTER_ALIAS

    override fun engineInit(random: SecureRandom?) {
      alias = ANDROID_KEYSTORE_MASTER_ALIAS
    }

    override fun engineInit(params: AlgorithmParameterSpec, random: SecureRandom?) {
      alias = (params as? KeyGenParameterSpec)?.keystoreAlias ?: ANDROID_KEYSTORE_MASTER_ALIAS
    }

    override fun engineInit(keysize: Int, random: SecureRandom?) {
      alias = ANDROID_KEYSTORE_MASTER_ALIAS
    }

    override fun engineGenerateKey(): SecretKey {
      val bytes = ByteArray(32)
      SecureRandom().nextBytes(bytes)
      return SecretKeySpec(bytes, "AES").also { TestAndroidKeyStoreState.keys[alias] = it }
    }
  }

  private companion object {
    const val ANDROID_KEYSTORE_PROVIDER = "AndroidKeyStore"
    const val ANDROID_KEYSTORE_MASTER_ALIAS = "_androidx_security_master_key_"
  }}
