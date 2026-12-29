package app.nanoflow.host

import android.content.Context
import android.content.SharedPreferences
import android.net.Network
import androidx.datastore.preferences.core.edit
import java.util.UUID
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicReference
import kotlinx.coroutines.runBlocking
import org.junit.After
import org.junit.Before
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class NanoflowWidgetUninstallLifecycleTest {
  private lateinit var context: Context
  private lateinit var secure: SharedPreferences
  private lateinit var store: NanoflowWidgetStore

  @Before
  fun setUp(): Unit = runBlocking {
    context = RuntimeEnvironment.getApplication()
    context.widgetDataStore.edit { it.clear() }
    secure = context.getSharedPreferences("uninstall-lifecycle-${System.nanoTime()}", Context.MODE_PRIVATE)
    secure.edit().clear().commit()
    store = NanoflowWidgetStore(context, secure)
    NanoflowWidgetUninstallVault.factoryForTest = { NanoflowWidgetUninstallVault(context, secure) }
  }

  @After
  fun tearDown(): Unit = runBlocking {
    NanoflowWidgetUninstallVault.factoryForTest = null
    NanoflowWidgetLifecycleCallbackProcessCoordinator.storeProviderForTest = null
    NanoflowWidgetLifecycleCallbackProcessCoordinator.installedWidgetIdsProviderForTest = null
    NanoflowWidgetLifecycleCallbackProcessCoordinator.enqueueUninstallWorkerForTest = null
    context.widgetDataStore.edit { it.clear() }
    secure.edit().clear().commit()
  }

  @Test
  fun `deletion persists credential and intent before retiring the local instance`(): Unit = runBlocking {
    val host = 313
    val instanceId = UUID.randomUUID().toString()
    seedBoundWidget(host, instanceId)
    val finished = CountDownLatch(1)
    val intentBeforeRetirement = AtomicBoolean(false)
    NanoflowWidgetLifecycleCallbackProcessCoordinator.installedWidgetIdsProviderForTest = { emptySet() }
    NanoflowWidgetLifecycleCallbackProcessCoordinator.storeProviderForTest = { store }
    NanoflowWidgetLifecycleCallbackProcessCoordinator.enqueueUninstallWorkerForTest = {
      val visible = runBlocking { NanoflowWidgetUninstallOutbox(context).read().isNotEmpty() }
      val retired = runBlocking { store.readInstanceId(host) == null }
      if (visible && !retired) intentBeforeRetirement.set(true)
    }

    NanoflowWidgetLifecycleCallbackProcessCoordinator.submitDeleted(
      context = context,
      appWidgetIds = intArrayOf(host),
      hasWidgetsRemaining = false,
      finish = { finished.countDown() },
    )

    assertTrue(finished.await(10, TimeUnit.SECONDS), "deletion callback did not finish")
    assertTrue(intentBeforeRetirement.get(), "worker must see the durable intent before local retirement")
    val intent = NanoflowWidgetUninstallOutbox(context).read().single()
    assertEquals(instanceId, intent.instanceId)
    assertEquals(host.toString(), intent.hostInstanceId)
    assertEquals("pending", intent.status)
    assertNotNull(NanoflowWidgetUninstallVault(context, secure).read(intent.operationId))
    assertNull(store.readInstanceId(host), "local instance must be retired after intent persistence")
    assertNull(store.readBinding(), "last-widget deletion clears the binding")
    assertNotNull(
      NanoflowWidgetUninstallVault(context, secure).read(intent.operationId),
      "credential must survive the whole-state binding clear",
    )
  }

  @Test
  fun `activation fence persists at capture and supersedes an old queue intent on the same host`(): Unit = runBlocking {
    val host = 332
    val instance = UUID.randomUUID().toString()
    val oldActivation = assertNotNull(seedBoundWidget(host, instance, fenced = true))
    captureWithoutWorkerWake(host)
    val outbox = NanoflowWidgetUninstallOutbox(context)
    val oldIntent = outbox.read().single()
    assertEquals(oldActivation, oldIntent.activationId)

    val newActivation = assertNotNull(seedBoundWidget(host, instance, fenced = true))
    assertTrue(newActivation != oldActivation)
    val outcome = NanoflowWidgetUninstallDrain.run(
      context = context, store = store, outbox = outbox,
      remote = NanoflowWidgetUninstallRemote { _, _ -> error("stale activation must settle locally") },
      isInstalled = { true },
    )

    assertEquals(NanoflowWidgetUninstallDrainOutcome.NeedsReview, outcome)
    val evidence = outbox.readTerminalEvidence().single()
    assertEquals("WIDGET_ACTIVATION_MISMATCH", evidence.code)
    assertEquals(409, evidence.statusCode)
    assertEquals(oldActivation, evidence.activationId)
    assertEquals(instance, store.readInstanceId(host))
    assertEquals(newActivation, store.readCommittedActivationId(
      host, instance, assertNotNull(store.readBinding()), store.ensureDeviceIdentity(),
    ))
  }

  @Test
  fun `legacy null activation queue intent is terminal once the same host has a fenced activation`(): Unit = runBlocking {
    val host = 333
    val instance = UUID.randomUUID().toString()
    assertNull(seedBoundWidget(host, instance, fenced = false))
    captureWithoutWorkerWake(host)
    val outbox = NanoflowWidgetUninstallOutbox(context)
    assertNull(outbox.read().single().activationId)

    val activation = assertNotNull(seedBoundWidget(host, instance, fenced = true))
    val outcome = NanoflowWidgetUninstallDrain.run(
      context = context, store = store, outbox = outbox,
      remote = NanoflowWidgetUninstallRemote { _, _ -> error("legacy stale intent must settle locally") },
      isInstalled = { true },
    )

    assertEquals(NanoflowWidgetUninstallDrainOutcome.NeedsReview, outcome)
    val evidence = outbox.readTerminalEvidence().single()
    assertEquals("WIDGET_ACTIVATION_MISMATCH", evidence.code)
    assertEquals(409, evidence.statusCode)
    assertNull(evidence.activationId)
    assertEquals(instance, store.readInstanceId(host))
    assertEquals(activation, store.readCommittedActivationId(
      host, instance, assertNotNull(store.readBinding()), store.ensureDeviceIdentity(),
    ))
  }

  @Test
  fun `a last-widget delete and disable callback append exactly once`(): Unit = runBlocking {
    val host = 327
    val instanceId = UUID.randomUUID().toString()
    seedBoundWidget(host, instanceId)
    NanoflowWidgetLifecycleCallbackProcessCoordinator.installedWidgetIdsProviderForTest = { emptySet() }
    NanoflowWidgetLifecycleCallbackProcessCoordinator.storeProviderForTest = { store }
    val enqueues = AtomicInteger()
    NanoflowWidgetLifecycleCallbackProcessCoordinator.enqueueUninstallWorkerForTest = {
      enqueues.incrementAndGet()
    }

    val deleted = CountDownLatch(1)
    NanoflowWidgetLifecycleCallbackProcessCoordinator.submitDeleted(
      context = context,
      appWidgetIds = intArrayOf(host),
      hasWidgetsRemaining = false,
      finish = { deleted.countDown() },
    )
    assertTrue(deleted.await(10, TimeUnit.SECONDS), "delete callback did not finish")

    val disabled = CountDownLatch(1)
    NanoflowWidgetLifecycleCallbackProcessCoordinator.submitDisabled(
      context = context,
      finish = { disabled.countDown() },
    )
    assertTrue(disabled.await(10, TimeUnit.SECONDS), "disable callback did not finish")

    assertEquals(1, enqueues.get())
    val intent = NanoflowWidgetUninstallOutbox(context).read().single()
    assertEquals(instanceId, intent.instanceId)
    assertNotNull(NanoflowWidgetUninstallVault(context, secure).read(intent.operationId))
  }

  @Test
  fun `a partially deleted batch still schedules the captured intent`(): Unit = runBlocking {
    val host = 328
    val stillInstalled = 329
    val hostInstanceId = UUID.randomUUID().toString()
    val stillInstanceId = UUID.randomUUID().toString()
    seedBoundWidget(host, hostInstanceId)
    seedBoundWidget(stillInstalled, stillInstanceId)
    NanoflowWidgetLifecycleCallbackProcessCoordinator.installedWidgetIdsProviderForTest = { setOf(stillInstalled) }
    NanoflowWidgetLifecycleCallbackProcessCoordinator.storeProviderForTest = { store }
    val enqueues = AtomicInteger()
    NanoflowWidgetLifecycleCallbackProcessCoordinator.enqueueUninstallWorkerForTest = {
      enqueues.incrementAndGet()
    }
    val finished = CountDownLatch(1)

    NanoflowWidgetLifecycleCallbackProcessCoordinator.submitDeleted(
      context = context,
      appWidgetIds = intArrayOf(host, stillInstalled),
      hasWidgetsRemaining = true,
      finish = { finished.countDown() },
    )

    assertTrue(finished.await(10, TimeUnit.SECONDS), "partial delete callback did not finish")
    assertEquals(1, enqueues.get())
    val captured = NanoflowWidgetUninstallOutbox(context).read().single()
    assertEquals(host, captured.appWidgetId)
    assertEquals(hostInstanceId, captured.instanceId)
    assertNull(store.readInstanceId(host), "the deleted widget must be retired")
    assertEquals(stillInstanceId, store.readInstanceId(stillInstalled), "the live widget must remain bound")
  }

  @Test
  fun `credential commit failure keeps the capture scheduled and binding intact`(): Unit = runBlocking {
    val host = 330
    val instanceId = UUID.randomUUID().toString()
    seedBoundWidget(host, instanceId)
    val identity = store.ensureDeviceIdentity()
    val failingPreferences = FailingCredentialPreferences(identity.installationId)
    NanoflowWidgetUninstallVault.factoryForTest = { NanoflowWidgetUninstallVault(context, failingPreferences) }
    NanoflowWidgetLifecycleCallbackProcessCoordinator.installedWidgetIdsProviderForTest = { emptySet() }
    NanoflowWidgetLifecycleCallbackProcessCoordinator.storeProviderForTest = { store }
    val enqueues = AtomicInteger()
    NanoflowWidgetLifecycleCallbackProcessCoordinator.enqueueUninstallWorkerForTest = {
      enqueues.incrementAndGet()
    }
    val finished = CountDownLatch(1)

    NanoflowWidgetLifecycleCallbackProcessCoordinator.submitDeleted(
      context = context,
      appWidgetIds = intArrayOf(host),
      hasWidgetsRemaining = false,
      finish = { finished.countDown() },
    )

    assertTrue(finished.await(10, TimeUnit.SECONDS), "delete callback did not finish")
    assertEquals(1, enqueues.get())
    val captured = NanoflowWidgetUninstallOutbox(context).read().single()
    assertEquals(host, captured.appWidgetId)
    assertEquals(instanceId, captured.instanceId)
    assertNotNull(store.readBinding(), "a failed credential commit must keep the binding recoverable")
    assertEquals(instanceId, store.readInstanceId(host), "a failed credential commit must not retire the widget")
  }

  @Test
  fun `unavailable default network leaves the pending intent and vault untouched`(): Unit = runBlocking {
    val host = 331
    val instanceId = UUID.randomUUID().toString()
    seedBoundWidget(host, instanceId)
    captureWithoutWorkerWake(host)
    val identity = store.ensureDeviceIdentity()
    val throwingPreferences = FailingCredentialPreferences(identity.installationId, throwOnRead = true)
    val vault = NanoflowWidgetUninstallVault(context, throwingPreferences)
    val outbox = NanoflowWidgetUninstallOutbox(context)
    var remoteCalls = 0

    val outcome = NanoflowWidgetUninstallDrain.run(
      context = context,
      store = store,
      outbox = outbox,
      remote = NanoflowWidgetUninstallRemote { _, _ ->
        remoteCalls += 1
        NanoflowWidgetUninstallRemoteResult.Uninstalled
      },
      vault = vault,
      isInstalled = { false },
      networkAvailable = { false },
    )

    assertEquals(NanoflowWidgetUninstallDrainOutcome.Retryable, outcome)
    val pending = outbox.read().single()
    assertEquals("pending", pending.status)
    assertEquals(0, pending.attemptCount)
    assertEquals(0, remoteCalls)
  }

  @Test
  fun `snapshot loss before claim leaves the intent and vault untouched`(): Unit = runBlocking {
    val host = 332
    val instanceId = UUID.randomUUID().toString()
    seedBoundWidget(host, instanceId)
    captureWithoutWorkerWake(host)
    val identity = store.ensureDeviceIdentity()
    val throwingPreferences = FailingCredentialPreferences(identity.installationId, throwOnRead = true)
    val vault = NanoflowWidgetUninstallVault(context, throwingPreferences)
    val outbox = NanoflowWidgetUninstallOutbox(context)
    var remoteCalls = 0

    val outcome = NanoflowWidgetUninstallDrain.run(
      context = context,
      store = store,
      outbox = outbox,
      remote = NanoflowWidgetUninstallRemote { _, _ ->
        remoteCalls += 1
        NanoflowWidgetUninstallRemoteResult.Uninstalled
      },
      vault = vault,
      isInstalled = { false },
      networkAvailable = { true },
      networkSnapshot = NanoflowWidgetUninstallNetworkSnapshot(
        network = testNetwork(12),
        hasInternet = true,
        isValidated = true,
        isVpn = false,
      ),
    )

    assertEquals(NanoflowWidgetUninstallDrainOutcome.Retryable, outcome)
    val pending = outbox.read().single()
    assertEquals("pending", pending.status)
    assertEquals(0, pending.attemptCount)
    assertEquals(0, remoteCalls)
  }

  @Test
  fun `retry after an interrupted callback keeps the intent until the server acknowledges`(): Unit = runBlocking {
    val host = 314
    val instanceId = UUID.randomUUID().toString()
    seedBoundWidget(host, instanceId)
    captureWithoutWorkerWake(host)

    val outbox = NanoflowWidgetUninstallOutbox(context)
    val pending = outbox.read().single()
    val retry = NanoflowWidgetUninstallDrain.run(
      context = context,
      store = store,
      outbox = outbox,
      remote = NanoflowWidgetUninstallRemote { _, _ ->
        NanoflowWidgetUninstallRemoteResult.Retryable("TRANSPORT_ERROR")
      },
      isInstalled = { false },
    )
    assertEquals(NanoflowWidgetUninstallDrainOutcome.Retryable, retry)
    val retained = outbox.read().single()
    assertEquals("failed", retained.status)
    assertEquals(1, retained.attemptCount)
    assertEquals("TRANSPORT_ERROR", retained.lastError)
    assertNotNull(NanoflowWidgetUninstallVault(context, secure).read(pending.operationId))

    val completed = NanoflowWidgetUninstallDrain.run(
      context = context,
      store = store,
      outbox = outbox,
      remote = NanoflowWidgetUninstallRemote { _, _ -> NanoflowWidgetUninstallRemoteResult.Uninstalled },
      isInstalled = { false },
    )
    assertEquals(NanoflowWidgetUninstallDrainOutcome.Completed, completed)
    assertTrue(outbox.read().isEmpty())
    assertNull(NanoflowWidgetUninstallVault(context, secure).read(pending.operationId))
  }

  @Test
  fun `a recreated instance on the same host is never retired by an old intent`(): Unit = runBlocking {
    val host = 315
    val original = UUID.randomUUID().toString()
    seedBoundWidget(host, original)
    captureWithoutWorkerWake(host)
    val pending = NanoflowWidgetUninstallOutbox(context).read().single()

    val recreated = UUID.randomUUID().toString()
    seedBoundWidget(host, recreated, generation = 2)
    val sent = AtomicReference<NanoflowWidgetUninstallIntent>()

    val completed = NanoflowWidgetUninstallDrain.run(
      context = context,
      store = store,
      outbox = NanoflowWidgetUninstallOutbox(context),
      remote = NanoflowWidgetUninstallRemote { intent, _ ->
        sent.set(intent)
        NanoflowWidgetUninstallRemoteResult.Uninstalled
      },
      isInstalled = { true },
    )

    assertEquals(NanoflowWidgetUninstallDrainOutcome.Completed, completed)
    assertEquals(original, sent.get().instanceId, "only the captured incarnation may be sent")
    assertEquals(recreated, store.readInstanceId(host), "new incarnation must stay bound")
    assertEquals("4x2", store.readSizeBucket(host))
    assertTrue(NanoflowWidgetUninstallOutbox(context).read().isEmpty())
    assertNull(NanoflowWidgetUninstallVault(context, secure).read(pending.operationId))
  }

  @Test
  fun `an exact instance is retired even when the callback never cleared local state`(): Unit = runBlocking {
    val host = 316
    val instanceId = UUID.randomUUID().toString()
    seedBoundWidget(host, instanceId)
    val vault = NanoflowWidgetUninstallVault(context, secure)
    val preparation = store.prepareUninstallForDeletion(host, vault)
    assertTrue(preparation is NanoflowWidgetUninstallPreparation.Ready, "binding must be capturable")
    val capture = (preparation as NanoflowWidgetUninstallPreparation.Ready).capture
    NanoflowWidgetUninstallOutbox(context).put(capture.intent)
    store.persistUninstallCredential(capture.intent.operationId, capture.credential, vault)
    assertEquals(instanceId, store.readInstanceId(host))

    val completed = NanoflowWidgetUninstallDrain.run(
      context = context,
      store = store,
      outbox = NanoflowWidgetUninstallOutbox(context),
      remote = NanoflowWidgetUninstallRemote { _, _ -> NanoflowWidgetUninstallRemoteResult.Uninstalled },
      isInstalled = { false },
    )

    assertEquals(NanoflowWidgetUninstallDrainOutcome.Completed, completed)
    assertNull(store.readInstanceId(host), "ack must retire the exact instance that was sent")
    assertTrue(NanoflowWidgetUninstallOutbox(context).read().isEmpty())
  }

  @Test
  fun `a terminal generation conflict stays inspectable and never clears local state`(): Unit = runBlocking {
    val host = 317
    val instanceId = UUID.randomUUID().toString()
    seedBoundWidget(host, instanceId)
    captureWithoutWorkerWake(host)
    val pending = NanoflowWidgetUninstallOutbox(context).read().single()
    store.persistInstanceId(host, instanceId)

    val outcome = NanoflowWidgetUninstallDrain.run(
      context = context,
      store = store,
      outbox = NanoflowWidgetUninstallOutbox(context),
      remote = NanoflowWidgetUninstallRemote { _, _ ->
        NanoflowWidgetUninstallRemoteResult.Terminal("BINDING_GENERATION_MISMATCH", 409)
      },
      isInstalled = { false },
    )

    assertEquals(NanoflowWidgetUninstallDrainOutcome.NeedsReview, outcome)
    assertTrue(NanoflowWidgetUninstallOutbox(context).read().isEmpty(), "terminal outcomes leave the retry queue")
    val evidence = NanoflowWidgetUninstallOutbox(context).readTerminalEvidence().single()
    assertEquals(pending.operationId, evidence.operationId)
    assertEquals("BINDING_GENERATION_MISMATCH", evidence.code)
    assertEquals(409, evidence.statusCode)
    assertEquals(instanceId, store.readInstanceId(host), "terminal rejection must not retire local state")
    assertNull(
      NanoflowWidgetUninstallVault(context, secure).read(pending.operationId),
      "a settled terminal outcome no longer needs the settlement credential",
    )
  }

  @Test
  fun `a superseded binding makes a missing credential terminal`(): Unit = runBlocking {
    val host = 326
    val original = UUID.randomUUID().toString()
    seedBoundWidget(host, original)
    captureWithoutWorkerWake(host)
    val pending = NanoflowWidgetUninstallOutbox(context).read().single()
    NanoflowWidgetUninstallVault(context, secure).clear(pending.operationId)

    val recreated = UUID.randomUUID().toString()
    seedBoundWidget(host, recreated, generation = 2)

    val outcome = NanoflowWidgetUninstallDrain.run(
      context = context,
      store = store,
      outbox = NanoflowWidgetUninstallOutbox(context),
      remote = NanoflowWidgetUninstallRemote { _, _ -> error("a superseded intent must not be sent") },
      isInstalled = { false },
    )

    assertEquals(NanoflowWidgetUninstallDrainOutcome.NeedsReview, outcome)
    assertTrue(NanoflowWidgetUninstallOutbox(context).read().isEmpty())
    assertEquals("binding-superseded", NanoflowWidgetUninstallOutbox(context).readTerminalEvidence().single().code)
    assertEquals(recreated, store.readInstanceId(host), "the recreated instance must stay bound")
  }

  @Test
  fun `a guarded clear refuses a still-installed host`(): Unit = runBlocking {
    val host = 322
    val instanceId = UUID.randomUUID().toString()
    seedBoundWidget(host, instanceId)

    assertTrue(!store.clearWidgetState(host, instanceId) { true })
    assertEquals(instanceId, store.readInstanceId(host))

    assertTrue(store.clearWidgetState(host, instanceId) { false })
    assertNull(store.readInstanceId(host))
  }

  @Test
  fun `a guarded clear never touches a different instance on the same host`(): Unit = runBlocking {
    val host = 323
    val original = UUID.randomUUID().toString()
    val recreated = UUID.randomUUID().toString()
    seedBoundWidget(host, original)
    store.persistInstanceId(host, recreated)

    assertTrue(!store.clearWidgetState(host, original) { false })
    assertEquals(recreated, store.readInstanceId(host))
    assertEquals("4x2", store.readSizeBucket(host))
  }

  @Test
  fun `a guarded whole-state clear refuses while any widget is installed`(): Unit = runBlocking {
    val host = 324
    val instanceId = UUID.randomUUID().toString()
    seedBoundWidget(host, instanceId)

    assertTrue(!store.clearAllWidgetState { true })
    assertNotNull(store.readBinding())
    assertEquals(instanceId, store.readInstanceId(host))

    assertTrue(store.clearAllWidgetState { false })
    assertNull(store.readBinding())
    assertNull(store.readInstanceId(host))
  }

  @Test
  fun `a widget bound during last-widget retirement is not wiped`(): Unit = runBlocking {
    val host = 325
    val instanceId = UUID.randomUUID().toString()
    seedBoundWidget(host, instanceId)
    var calls = 0
    NanoflowWidgetLifecycleCallbackProcessCoordinator.installedWidgetIdsProviderForTest = {
      if (calls++ == 0) emptySet() else setOf(host)
    }
    NanoflowWidgetLifecycleCallbackProcessCoordinator.storeProviderForTest = { store }
    NanoflowWidgetLifecycleCallbackProcessCoordinator.enqueueUninstallWorkerForTest = { }
    val finished = CountDownLatch(1)

    NanoflowWidgetLifecycleCallbackProcessCoordinator.submitDeleted(
      context = context,
      appWidgetIds = intArrayOf(host),
      hasWidgetsRemaining = false,
      finish = { finished.countDown() },
    )

    assertTrue(finished.await(10, TimeUnit.SECONDS), "deletion callback did not finish")
    assertEquals(instanceId, store.readInstanceId(host), "re-bound host must keep its instance state")
    assertNotNull(store.readBinding(), "binding must not be cleared while a widget is installed")
    assertEquals(1, NanoflowWidgetUninstallOutbox(context).read().size, "intent is still captured")
  }

  @Test
  fun `a non-last widget deletion keeps the binding and other instances`(): Unit = runBlocking {
    val host = 318
    val other = 319
    val instanceId = UUID.randomUUID().toString()
    seedBoundWidget(host, instanceId)
    store.persistInstanceId(other, UUID.randomUUID().toString())
    store.persistSizeBucket(other, "4x2")
    NanoflowWidgetLifecycleCallbackProcessCoordinator.installedWidgetIdsProviderForTest = { setOf(other) }
    NanoflowWidgetLifecycleCallbackProcessCoordinator.storeProviderForTest = { store }
    NanoflowWidgetLifecycleCallbackProcessCoordinator.enqueueUninstallWorkerForTest = { }
    val finished = CountDownLatch(1)

    NanoflowWidgetLifecycleCallbackProcessCoordinator.submitDeleted(
      context = context,
      appWidgetIds = intArrayOf(host),
      hasWidgetsRemaining = true,
      finish = { finished.countDown() },
    )

    assertTrue(finished.await(10, TimeUnit.SECONDS), "deletion callback did not finish")
    assertEquals(1, NanoflowWidgetUninstallOutbox(context).read().size)
    assertNull(store.readInstanceId(host))
    assertNotNull(store.readInstanceId(other), "other widget instances must be preserved")
    assertNotNull(store.readBinding(), "binding must survive a non-last deletion")
  }

  @Test
  fun `a missed delete callback is still captured before a whole-state clear`(): Unit = runBlocking {
    val orphan = 320
    val instanceId = UUID.randomUUID().toString()
    seedBoundWidget(orphan, instanceId)
    NanoflowWidgetLifecycleCallbackProcessCoordinator.installedWidgetIdsProviderForTest = { emptySet() }
    NanoflowWidgetLifecycleCallbackProcessCoordinator.storeProviderForTest = { store }
    NanoflowWidgetLifecycleCallbackProcessCoordinator.enqueueUninstallWorkerForTest = { }
    val finished = CountDownLatch(1)

    NanoflowWidgetLifecycleCallbackProcessCoordinator.submitDeleted(
      context = context,
      appWidgetIds = intArrayOf(321),
      hasWidgetsRemaining = false,
      finish = { finished.countDown() },
    )

    assertTrue(finished.await(10, TimeUnit.SECONDS), "deletion callback did not finish")
    val intent = NanoflowWidgetUninstallOutbox(context).read().single()
    assertEquals(orphan, intent.appWidgetId)
    assertEquals(instanceId, intent.instanceId)
    assertNotNull(NanoflowWidgetUninstallVault(context, secure).read(intent.operationId))
    assertNull(store.readBinding(), "whole-state clear still runs after capture")
  }

  @Test
  fun `a legacy binding stored under another project is blocked without clearing evidence`(): Unit = runBlocking {
    val host = 322
    val instanceId = UUID.randomUUID().toString()
    seedBoundWidget(host, instanceId)
    secure.edit().putString("binding.supabaseUrl", "https://otheraccount.supabase.co").commit()
    val vault = NanoflowWidgetUninstallVault(context, secure)

    val preparation = store.prepareUninstallForDeletion(host, vault)

    assertTrue(preparation is NanoflowWidgetUninstallPreparation.Blocked)
    assertNotNull(store.readBinding())
    assertEquals(instanceId, store.readInstanceId(host))
    assertTrue(NanoflowWidgetUninstallOutbox(context).read().isEmpty())
  }

  @Test
  fun `recovery re-capture is refused when the stored project no longer matches the pin`(): Unit = runBlocking {
    val host = 323
    val instanceId = UUID.randomUUID().toString()
    seedBoundWidget(host, instanceId)
    val vault = NanoflowWidgetUninstallVault(context, secure)
    val preparation = store.prepareUninstallForDeletion(host, vault)
    assertTrue(preparation is NanoflowWidgetUninstallPreparation.Ready)
    val capture = (preparation as NanoflowWidgetUninstallPreparation.Ready).capture

    secure.edit().putString("binding.supabaseUrl", "https://otheraccount.supabase.co").commit()

    assertNull(store.captureUninstallCredential(capture.intent, vault))
  }

  @Test
  fun `a missing legacy origin settles as terminal without retry or request`(): Unit = runBlocking {
    val host = 324
    val instanceId = UUID.randomUUID().toString()
    seedBoundWidget(host, instanceId)
    val vault = NanoflowWidgetUninstallVault(context, secure)
    val preparation = store.prepareUninstallForDeletion(host, vault)
    assertTrue(preparation is NanoflowWidgetUninstallPreparation.Ready)
    val intent = (preparation as NanoflowWidgetUninstallPreparation.Ready).capture.intent
    NanoflowWidgetUninstallOutbox(context).put(intent)
    secure.edit().remove("binding.supabaseUrl").commit()

    val outcome = NanoflowWidgetUninstallDrain.run(
      context = context,
      store = store,
      outbox = NanoflowWidgetUninstallOutbox(context),
      remote = NanoflowWidgetUninstallRemote { _, _ -> error("missing origin must not send") },
      isInstalled = { false },
    )

    assertEquals(NanoflowWidgetUninstallDrainOutcome.NeedsReview, outcome)
    assertTrue(NanoflowWidgetUninstallOutbox(context).read().isEmpty())
    assertEquals("origin-unavailable", NanoflowWidgetUninstallOutbox(context).readTerminalEvidence().single().code)
    assertNotNull(store.readBinding(), "origin rejection must preserve binding evidence")
    assertEquals(instanceId, store.readInstanceId(host))
  }

  @Test
  fun `a foreign origin settles as terminal without retry or request`(): Unit = runBlocking {
    val host = 325
    val instanceId = UUID.randomUUID().toString()
    seedBoundWidget(host, instanceId)
    val vault = NanoflowWidgetUninstallVault(context, secure)
    val preparation = store.prepareUninstallForDeletion(host, vault)
    assertTrue(preparation is NanoflowWidgetUninstallPreparation.Ready)
    val intent = (preparation as NanoflowWidgetUninstallPreparation.Ready).capture.intent
    NanoflowWidgetUninstallOutbox(context).put(intent)
    secure.edit().putString("binding.supabaseUrl", "https://otheraccount.supabase.co").commit()

    val outcome = NanoflowWidgetUninstallDrain.run(
      context = context,
      store = store,
      outbox = NanoflowWidgetUninstallOutbox(context),
      remote = NanoflowWidgetUninstallRemote { _, _ -> error("foreign origin must not send") },
      isInstalled = { false },
    )

    assertEquals(NanoflowWidgetUninstallDrainOutcome.NeedsReview, outcome)
    assertTrue(NanoflowWidgetUninstallOutbox(context).read().isEmpty())
    assertEquals("origin-mismatch", NanoflowWidgetUninstallOutbox(context).readTerminalEvidence().single().code)
    assertNotNull(store.readBinding(), "origin rejection must preserve binding evidence")
    assertEquals(instanceId, store.readInstanceId(host))
  }

  private suspend fun seedBoundWidget(
    host: Int,
    instanceId: String,
    generation: Int = 1,
    fenced: Boolean = false,
  ): String? {
    val identity = store.ensureDeviceIdentity()
    store.persistInstanceId(host, instanceId)
    store.persistSizeBucket(host, "4x2")
    val owner = if (fenced) "00000000-0000-4000-8000-${host.toString().padStart(12, '0')}" else null
    val nonce = if (fenced) {
      val scope = NanoflowWidgetOwnerScope(identity.installationId, identity.deviceId, host.toString())
      val prepared = store.ownerBinding.prepare(host, identity, null) as NanoflowWidgetOwnerPreparation.Ready
      val contextNonce = assertNotNull(prepared.state.pending).nonce
      assertTrue(store.ownerBinding.select(
        WidgetOwnerContextPayload(
          identity.installationId, identity.deviceId, host.toString(), contextNonce, assertNotNull(owner), instanceId,
        ),
        scope,
      ))
      assertNotNull(store.readPendingBootstrap(host)).nonce
    } else {
      store.issueBootstrapNonce(host, null)
    }
    store.finalizeBootstrapPayload(
      WidgetBootstrapPayload(
        widgetToken = "widget-token-$host",
        installationId = identity.installationId,
        deviceId = identity.deviceId,
        supabaseUrl = testWidgetSupabaseUrl(),
        bindingGeneration = generation,
        expiresAt = "2099-01-01T00:00:00Z",
        bootstrapNonce = nonce,
        instanceId = instanceId,
        hostInstanceId = host.toString(),
        bootstrapPhase = NanoflowBootstrapContract.PHASE_REGISTER.takeIf { fenced },
        ownerUserId = owner,
        widgetActivationId = nonce.takeIf { fenced },
      ),
      acceptedPushToken = null,
    )
    return nonce.takeIf { fenced }
  }

  private suspend fun captureWithoutWorkerWake(host: Int) {
    NanoflowWidgetLifecycleCallbackProcessCoordinator.installedWidgetIdsProviderForTest = { emptySet() }
    NanoflowWidgetLifecycleCallbackProcessCoordinator.storeProviderForTest = { store }
    NanoflowWidgetLifecycleCallbackProcessCoordinator.enqueueUninstallWorkerForTest = { }
    val finished = CountDownLatch(1)
    NanoflowWidgetLifecycleCallbackProcessCoordinator.submitDeleted(
      context = context,
      appWidgetIds = intArrayOf(host),
      hasWidgetsRemaining = true,
      finish = { finished.countDown() },
    )
    assertTrue(finished.await(10, TimeUnit.SECONDS), "deletion callback did not finish")
  }
}

private fun testNetwork(id: Int): Network =
  Network::class.java.getDeclaredConstructor(Int::class.javaPrimitiveType).apply {
    isAccessible = true
  }.newInstance(id)

private class FailingCredentialPreferences(
  private val installationId: String,
  private val throwOnRead: Boolean = false,
) : SharedPreferences {
  override fun getAll(): MutableMap<String, *> = mutableMapOf<String, Any?>()

  override fun getString(key: String?, defValue: String?): String? {
    if (throwOnRead) throw IllegalStateException("credential read should not occur")
    return if (key == "binding.installationId") installationId else defValue
  }

  override fun getStringSet(key: String?, defValues: MutableSet<String>?): MutableSet<String>? = defValues
  override fun getInt(key: String?, defValue: Int): Int = defValue
  override fun getLong(key: String?, defValue: Long): Long = defValue
  override fun getFloat(key: String?, defValue: Float): Float = defValue
  override fun getBoolean(key: String?, defValue: Boolean): Boolean = defValue
  override fun contains(key: String?): Boolean = false
  override fun edit(): SharedPreferences.Editor = object : SharedPreferences.Editor {
    override fun putString(key: String?, value: String?): SharedPreferences.Editor =
      throw IllegalStateException("credential write failed")
    override fun putStringSet(key: String?, values: MutableSet<String>?): SharedPreferences.Editor = this
    override fun putInt(key: String?, value: Int): SharedPreferences.Editor = this
    override fun putLong(key: String?, value: Long): SharedPreferences.Editor = this
    override fun putFloat(key: String?, value: Float): SharedPreferences.Editor = this
    override fun putBoolean(key: String?, value: Boolean): SharedPreferences.Editor = this
    override fun remove(key: String?): SharedPreferences.Editor = this
    override fun clear(): SharedPreferences.Editor = this
    override fun commit(): Boolean = false
    override fun apply(): Unit = Unit
  }

  override fun registerOnSharedPreferenceChangeListener(
    listener: SharedPreferences.OnSharedPreferenceChangeListener?,
  ): Unit = Unit

  override fun unregisterOnSharedPreferenceChangeListener(
    listener: SharedPreferences.OnSharedPreferenceChangeListener?,
  ): Unit = Unit
}
