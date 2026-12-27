package app.nanoflow.host

import android.content.Context
import android.content.ContextWrapper
import android.content.SharedPreferences
import androidx.datastore.preferences.core.edit
import androidx.test.core.app.ApplicationProvider
import java.io.File
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.runBlocking
import org.junit.After
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertTrue

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class NanoflowWidgetReplayEvidenceExporterTest {
  private lateinit var context: Context
  private lateinit var archive: NanoflowWidgetReplayArchiveStore
  private lateinit var securePreferences: SharedPreferences
  private lateinit var exportStore: NanoflowWidgetStore

  @Before
  fun setUp() {
    context = ApplicationProvider.getApplicationContext()
    archive = NanoflowWidgetReplayArchiveStore(context)
    archive.clearForTest()
    securePreferences = context.getSharedPreferences("export-evidence-fixture", Context.MODE_PRIVATE)
    securePreferences.edit().clear().commit()
    exportStore = NanoflowWidgetStore(context, securePreferences)
    runBlocking { context.widgetDataStore.edit { it.clear() } }
    completeFile().delete()
    partialFile().delete()
    NanoflowWidgetReplayEvidenceExporter.storeFactoryForTest = { exportStore }
  }

  @After
  fun tearDown() {
    NanoflowWidgetReplayEvidenceExporter.storeFactoryForTest = null
    completeFile().delete()
    partialFile().delete()
    archive.clearForTest()
    runBlocking { context.widgetDataStore.edit { it.clear() } }
    runCatching { securePreferences.edit().clear().commit() }
  }

  @Test
  fun `complete support file is not overwritten by a later partial export`() = runBlocking {
    val store = NanoflowWidgetReplayStore(context)
    store.persist(event("healthy", "owner-a", 2, "needs-review"))

    val complete = assertNotNull(NanoflowWidgetReplayEvidenceExporter.exportIfNeeded(context))
    assertEquals(NanoflowWidgetReplayEvidenceExporter.FILE_NAME, complete.name)
    val completeText = complete.readText()
    assertTrue(completeText.contains("healthy"))
    assertFalse(completeText.contains("\"partial\":true"))

    File(archiveRoot(), "segment-00000001.json").writeText("""{"bad":true}""")
    val partial = assertNotNull(NanoflowWidgetReplayEvidenceExporter.exportIfNeeded(context))
    assertEquals(NanoflowWidgetReplayEvidenceExporter.PARTIAL_FILE_NAME, partial.name)
    assertEquals(completeText, complete.readText())

    val partialText = partial.readText()
    assertTrue(partialText.contains("\"schemaVersion\":2"))
    assertTrue(partialText.contains("\"restorable\":false"))
    assertTrue(partialText.contains("\"partial\":true"))
    assertTrue(partialText.contains("\"corruptSegments\""))
    assertTrue(partialText.contains("\"generation\""))
    assertTrue(partialText.contains("segment-00000001.json"))
    assertTrue(partialText.contains("quarantine/"))
    assertFalse(partialText.contains("widget-token"))
  }

  @Test
  fun `all corrupt archive writes partial support file without complete file`() = runBlocking {
    val store = NanoflowWidgetReplayStore(context)
    store.persist(event("corrupt", "owner-a", 2, "needs-review"))
    File(archiveRoot(), "segment-00000001.json").writeText("""{"bad":true}""")

    val partial = assertNotNull(NanoflowWidgetReplayEvidenceExporter.exportIfNeeded(context))
    assertEquals(NanoflowWidgetReplayEvidenceExporter.PARTIAL_FILE_NAME, partial.name)
    assertFalse(completeFile().exists())
    val text = partial.readText()
    assertTrue(text.contains("\"partial\":true"))
    assertTrue(text.contains("segment-00000001.json"))
    assertTrue(text.contains("corruptSegments"))
  }

  @Test
  fun `quarantine-only support export is readable without owner guesses`() = runBlocking {
    archive.quarantineLegacy("legacy-bytes", "legacy-archive")

    val partial = assertNotNull(NanoflowWidgetReplayEvidenceExporter.exportIfNeeded(context))
    assertEquals(NanoflowWidgetReplayEvidenceExporter.PARTIAL_FILE_NAME, partial.name)
    assertFalse(completeFile().exists())
    val text = partial.readText()
    assertTrue(text.contains("legacy-archive"))
    assertTrue(text.contains("quarantined-legacy"))
    assertTrue(text.contains("\"generation\""))
    assertTrue(text.contains("\"ownerGroups\":[]"))
  }

  @Test
  fun `unchanged partial evidence is not rewritten on every refresh`() = runBlocking {
    archive.quarantineLegacy("legacy-bytes", "legacy-archive")

    val first = assertNotNull(NanoflowWidgetReplayEvidenceExporter.exportIfNeeded(context))
    val firstText = first.readText()
    Thread.sleep(20)
    val second = assertNotNull(NanoflowWidgetReplayEvidenceExporter.exportIfNeeded(context))

    assertEquals(first.name, second.name)
    assertEquals(firstText, second.readText())
  }

  @Test
  fun `complete export preserves owner groups and live archive source`() = runBlocking {
    val store = NanoflowWidgetReplayStore(context)
    store.persist(event("same-event", "owner-a", 2, "pending"))
    store.persist(event("same-event", "owner-a", 2, "needs-review"))

    val complete = assertNotNull(NanoflowWidgetReplayEvidenceExporter.exportIfNeeded(context))
    assertEquals(NanoflowWidgetReplayEvidenceExporter.FILE_NAME, complete.name)
    val text = complete.readText()
    assertTrue(text.contains("\"live\""))
    assertTrue(text.contains("\"archive\""))
    assertTrue(Regex("\"eventId\":\"same-event\"").findAll(text).count() >= 2)
    assertTrue(text.contains("owner-a"))
    assertFalse(text.contains("widget-token"))
  }

  @Test
  fun `partial support export keeps healthy owner groups and corrupt summary`() = runBlocking {
    val store = NanoflowWidgetReplayStore(context)
    store.persist(event("corrupt-first", "owner-a", 2, "needs-review"))
    store.persist(event("healthy-second", "owner-b", 2, "needs-review"))
    File(archiveRoot(), "segment-00000001.json").writeText("""{"bad":true}""")

    val partial = assertNotNull(NanoflowWidgetReplayEvidenceExporter.exportIfNeeded(context))
    assertEquals(NanoflowWidgetReplayEvidenceExporter.PARTIAL_FILE_NAME, partial.name)
    val text = partial.readText()
    assertTrue(text.contains("healthy-second"))
    assertTrue(text.contains("owner-b"))
    assertTrue(text.contains("segment-00000001.json"))
    assertTrue(text.contains("\"partial\":true"))
  }

  @Test
  fun `complete export removes stale partial after success`() = runBlocking {
    val store = NanoflowWidgetReplayStore(context)
    store.persist(event("healthy", "owner-a", 2, "needs-review"))
    partialFile().writeText("stale-partial")

    val complete = assertNotNull(NanoflowWidgetReplayEvidenceExporter.exportIfNeeded(context))
    assertEquals(NanoflowWidgetReplayEvidenceExporter.FILE_NAME, complete.name)
    assertTrue(complete.isFile)
    assertFalse(partialFile().exists())
  }

  @Test
  fun `export error leaves existing complete file intact`() = runBlocking {
    val store = NanoflowWidgetReplayStore(context)
    store.persist(event("healthy", "owner-a", 2, "needs-review"))
    completeFile().writeText("COMPLETE-SENTINEL")
    val failingContext = object : ContextWrapper(context) {
      override fun getApplicationContext(): Context = this
      override fun getFilesDir(): File = throw IllegalStateException("injected filesDir error")
    }

    val failure = runCatching {
      NanoflowWidgetReplayEvidenceExporter.exportIfNeeded(failingContext)
    }
    assertTrue(failure.isFailure)
    assertEquals("COMPLETE-SENTINEL", completeFile().readText())
    assertFalse(partialFile().exists())
  }

  @Test
  fun `cancellation leaves existing complete file intact`() = runBlocking {
    val store = NanoflowWidgetReplayStore(context)
    store.persist(event("healthy", "owner-a", 2, "needs-review"))
    completeFile().writeText("COMPLETE-SENTINEL")
    val cancellingContext = object : ContextWrapper(context) {
      override fun getApplicationContext(): Context = this
      override fun getFilesDir(): File = throw CancellationException("injected cancellation")
    }

    val failure = runCatching {
      NanoflowWidgetReplayEvidenceExporter.exportAfterWork(cancellingContext)
    }
    assertTrue(failure.exceptionOrNull() is CancellationException)
    assertEquals("COMPLETE-SENTINEL", completeFile().readText())
    assertFalse(partialFile().exists())
  }

  private fun archiveRoot() = File(context.noBackupFilesDir, "widget-replay-archive/v1")

  private fun completeFile() = File(context.filesDir, NanoflowWidgetReplayEvidenceExporter.FILE_NAME)

  private fun partialFile() = File(context.filesDir, NanoflowWidgetReplayEvidenceExporter.PARTIAL_FILE_NAME)

  private fun event(
    eventId: String,
    owner: String,
    generation: Int,
    status: String,
  ) = NanoflowWidgetReplayEvent(
    eventId = eventId,
    operationId = "operation-$eventId",
    kind = "focus-action",
    appWidgetId = 20_000 + eventId.hashCode().and(0x7fff),
    focusAction = NanoflowWidgetActionFactory.FOCUS_ACTION_COMPLETE,
    taskId = "task-$eventId",
    ownerDeviceId = owner,
    bindingGeneration = generation,
    status = status,
    appWidgetInstanceId = "instance-$eventId",
    createdAtMs = 1_000L,
    updatedAtMs = 2_000L,
  )
}