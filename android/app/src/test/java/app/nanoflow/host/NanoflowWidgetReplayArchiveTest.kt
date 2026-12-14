package app.nanoflow.host

import android.content.Context
import androidx.datastore.preferences.core.edit
import androidx.datastore.preferences.core.stringPreferencesKey
import androidx.test.core.app.ApplicationProvider
import java.io.File
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.builtins.ListSerializer
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import org.junit.After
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
class NanoflowWidgetReplayArchiveTest {
  private lateinit var context: Context
  private lateinit var archive: NanoflowWidgetReplayArchiveStore
  private val journalJson = Json { encodeDefaults = true; ignoreUnknownKeys = true }

  @Before
  fun setUp() {
    context = ApplicationProvider.getApplicationContext()
    archive = NanoflowWidgetReplayArchiveStore(context)
    archive.clearForTest()
    runBlocking { context.widgetDataStore.edit { it.clear() } }
  }

  @After
  fun tearDown() {
    archive.clearForTest()
    runBlocking { context.widgetDataStore.edit { it.clear() } }
  }

  @Test
  fun `segmented archive pages preserve every event and rebuilds a missing index`() = runBlocking {
    val events = (1..300).map { event(it, owner = "owner-a", generation = 2) }
    assertEquals(300, archive.appendAll(events))
    assertEquals(300, archive.readAll().map { it.eventId }.distinct().size)

    val first = archive.readPage("owner-a", 2, null, 200)
    assertEquals(200, first.events.size)
    assertNotNull(first.nextCursor)
    val second = archive.readPage("owner-a", 2, first.nextCursor, 200)
    assertEquals(100, second.events.size)
    assertNull(second.nextCursor)

    val index = indexFile()
    assertTrue(index.isFile)
    assertTrue(index.delete())
    assertEquals(300, archive.readAll().size)
    assertTrue(index.isFile)
  }

  @Test
  fun `archive append deduplicates original event ids`() = runBlocking {
    val event = event(1, owner = "owner-a", generation = 2)
    assertEquals(1, archive.appendAll(listOf(event, event)))
    assertEquals(0, archive.appendAll(listOf(event.copy(status = "retired-owner"))))
    assertEquals(1, archive.readAll().size)
  }

  @Test
  fun `legacy datastore archive migrates before its source is removed`() = runBlocking {
    val legacy = listOf(event(7, owner = "owner-a", generation = 2, status = "needs-review"))
    val key = stringPreferencesKey("replay.durableArchive")
    context.widgetDataStore.edit {
      it[key] = Json.encodeToString(ListSerializer(NanoflowWidgetReplayEvent.serializer()), legacy)
    }

    val replayStore = NanoflowWidgetReplayStore(context)
    assertEquals(listOf("event-7"), replayStore.read().map { it.eventId })
    assertNull(context.widgetDataStore.data.first()[key])
    assertEquals(listOf("event-7"), replayStore.read().map { it.eventId })
  }

  @Test
  fun `permanent evidence leaves the live journal beyond the old archive limit`() = runBlocking {
    val replayStore = NanoflowWidgetReplayStore(context)
    repeat(300) { index ->
      replayStore.persist(event(index, owner = "owner-a", generation = 2, status = "needs-review"))
    }
    assertTrue(replayStore.readLive().isEmpty())
    assertEquals(300, replayStore.readArchive().size)
    val page = replayStore.readArchivePage("owner-a", 2, null, 50)
    assertEquals(50, page.events.size)
    assertTrue(page.events.all { it.status == "needs-review" })
  }

  @Test
  fun `current owner archive page excludes foreign owners and generations`() = runBlocking {
    archive.appendAll(
      listOf(
        event(1, owner = "owner-a", generation = 2),
        event(2, owner = "owner-b", generation = 2),
        event(3, owner = "owner-a", generation = 3),
      ),
    )
    val page = archive.readPage("owner-a", 2, null, 10)
    assertEquals(listOf("event-1"), page.events.map { it.eventId })
  }

  @Test
  fun `stale index is rebuilt from durable segments without losing events`() = runBlocking {
    archive.appendAll((1..3).map { event(it, owner = "owner-a", generation = 2) })
    indexFile().writeText("""{"schemaVersion":1,"segments":[]}""")

    assertEquals(3, archive.readAll().size)
    assertTrue(indexFile().readText().contains("segment-00000001.json"))
  }

  @Test
  fun `orphan segment outside a non-empty index is discovered and indexed`() = runBlocking {
    archive.appendAll(listOf(event(1, owner = "owner-a", generation = 2)))
    val orphan = File(archiveRoot(), "segment-00000002.json")
    orphan.writeText(journalJson.encodeToString(ListSerializer(NanoflowWidgetReplayEvent.serializer()), listOf(event(2, owner = "owner-a", generation = 2))))

    assertEquals(listOf("event-1", "event-2"), archive.readAll().map { it.eventId }.sorted())
    assertTrue(indexFile().readText().contains("segment-00000002.json"))
  }

  @Test
  fun `corrupt segment is quarantined and the next read recovers remaining segments`() = runBlocking {
    archive.appendAll(listOf(event(1, owner = "owner-a", generation = 2)))
    val segment = File(archiveRoot(), "segment-00000001.json")
    val corruptBytes = """{"not":"valid-event-list"}""".toByteArray(Charsets.UTF_8)
    segment.writeBytes(corruptBytes)

    assertFailsWith<NanoflowWidgetReplayArchiveCorruptException> { archive.readAll() }
    Unit
    val preserved = quarantineFiles().first { it.name.contains("segment-00000001.json") }
    assertTrue(preserved.readBytes().contentEquals(corruptBytes))

    assertEquals(0, archive.readAll().size)
    archive.appendAll(listOf(event(2, owner = "owner-a", generation = 2)))
    assertEquals(listOf("event-2"), archive.readAll().map { it.eventId })
  }

  @Test
  fun `fsynced temp segment is promoted when its target is missing`() = runBlocking {
    archive.appendAll(listOf(event(1, owner = "owner-a", generation = 2)))
    val temp = File(archiveRoot(), "segment-00000002.json.tmp-deadbeef")
    temp.writeText(journalJson.encodeToString(ListSerializer(NanoflowWidgetReplayEvent.serializer()), listOf(event(2, owner = "owner-a", generation = 2))))

    assertEquals(listOf("event-1", "event-2"), archive.readAll().map { it.eventId }.sorted())
    assertTrue(File(archiveRoot(), "segment-00000002.json").isFile)
    assertTrue(!temp.exists())
  }

  @Test
  fun `live replay read never decodes archived segments`() = runBlocking {
    archive.appendAll(listOf(event(1, owner = "owner-a", generation = 2)))
    File(archiveRoot(), "segment-00000001.json").writeText("corrupt")

    val replayStore = NanoflowWidgetReplayStore(context)
    replayStore.persist(event(2, owner = "owner-a", generation = 2, status = "pending"))
    assertEquals(listOf("event-2"), replayStore.readLive().map { it.eventId })
    // The archived corruption is untouched because the hot path never reads it.
    assertEquals("corrupt", File(archiveRoot(), "segment-00000001.json").readText())
  }

  @Test
  fun `crash window duplicate between live journal and archive is projected once`() = runBlocking {
    val duplicate = event(9, owner = "owner-a", generation = 2)
    archive.appendAll(listOf(duplicate))
    val liveKey = stringPreferencesKey("replay.durableEvents")
    context.widgetDataStore.edit {
      it[liveKey] = Json.encodeToString(ListSerializer(NanoflowWidgetReplayEvent.serializer()), listOf(duplicate))
    }

    val snapshot = NanoflowWidgetReplayStore(context).readEvidenceSnapshot()
    assertEquals(listOf("event-9"), snapshot.live.map { it.eventId })
    assertTrue(snapshot.archive.isEmpty())
    assertEquals(listOf("event-9"), NanoflowWidgetReplayStore(context).read().map { it.eventId })
  }

  @Test
  fun `separate archive store instances serialize publication`() = runBlocking {
    val stores = List(4) { NanoflowWidgetReplayArchiveStore(context) }
    coroutineScope {
      (0 until 24).map { index ->
        async(Dispatchers.Default) {
          stores[index % stores.size].appendAll(
            listOf(event(index, owner = "owner-$index", generation = 2)),
          )
        }
      }.awaitAll()
    }
    assertEquals(24, archive.readAll().map { it.eventId }.distinct().size)
  }

  @Test
  fun `strict readAll still fails closed on a corrupt segment`() = runBlocking {
    archive.appendAll((0 until 300).map { event(it, owner = "owner-a", generation = 2) })
    File(archiveRoot(), "segment-00000002.json").writeText("""{"bad":true}""")

    assertFailsWith<NanoflowWidgetReplayArchiveCorruptException> { archive.readAll() }
    Unit
  }

  @Test
  fun `snapshot pages report corrupt segment while keeping healthy events`() = runBlocking {
    archive.appendAll((0 until 300).map { event(it, owner = "owner-a", generation = 2) })
    File(archiveRoot(), "segment-00000002.json").writeText("""{"bad":true}""")

    val events = mutableListOf<NanoflowWidgetReplayEvent>()
    val pages = mutableListOf<NanoflowWidgetReplayArchiveSnapshotPage>()
    val summary = archive.readPagesSnapshot("owner-a", 2, 100) { page ->
      events += page.events
      pages += page
      true
    }

    assertEquals(256, events.size)
    assertEquals("corrupt", summary.state)
    assertEquals(listOf("segment-00000002.json"), summary.corruptSegments.map { it.name })
    assertNotNull(summary.corruptSegments.single().quarantinedRelativePath)
    assertTrue(pages.flatMap { it.corruptSegments }.any { it.name == "segment-00000002.json" })
    assertEquals(256, archive.readAll().size)
  }

  @Test
  fun `snapshot cursor resumes without duplicates`() = runBlocking {
    archive.appendAll((0 until 300).map { event(it, owner = "owner-a", generation = 2) })

    val first = mutableListOf<NanoflowWidgetReplayEvent>()
    var nextCursor: String? = null
    archive.readPagesSnapshot("owner-a", 2, 100) { page ->
      first += page.events
      nextCursor = page.nextCursor
      false
    }
    assertEquals(100, first.size)
    val cursor = assertNotNull(nextCursor)

    val rest = mutableListOf<NanoflowWidgetReplayEvent>()
    archive.readPagesSnapshot("owner-a", 2, 100, cursor) { page ->
      rest += page.events
      true
    }
    assertEquals(300, (first + rest).map { it.eventId }.distinct().size)
  }

  @Test
  fun `summary is current after append and rebuilds after deletion`() = runBlocking {
    archive.appendAll(
      listOf(
        event(1, owner = "owner-a", generation = 2, status = "needs-review"),
        event(2, owner = "owner-a", generation = 2, status = "retired-owner"),
        event(3, owner = "owner-b", generation = 2, status = "needs-review"),
      ),
    )

    val current = archive.readSummary()
    assertEquals("current", current.state)
    assertTrue(current.hasEvidenceFor("owner-a", 2))
    assertTrue(!current.hasEvidenceFor("owner-a", 3))
    assertEquals(1, current.owners[nanoflowWidgetEvidenceOwnerKey("owner-a", 2)]?.needsReview)
    assertEquals(1, current.owners[nanoflowWidgetEvidenceOwnerKey("owner-a", 2)]?.retiredOwner)

    assertTrue(File(archiveRoot(), "summary.json").delete())
    assertEquals("missing", archive.readSummary().state)
    val rebuilt = archive.rebuildSummary()
    assertEquals("current", rebuilt.state)
    assertTrue(rebuilt.hasEvidenceFor("owner-b", 2))
  }

  @Test
  fun `summary becomes stale when its generation token does not match`() = runBlocking {
    archive.appendAll(listOf(event(1, owner = "owner-a", generation = 2)))
    File(archiveRoot(), "generation.txt").writeText("outdated")

    assertEquals("stale", archive.readSummary().state)
    assertEquals("current", archive.rebuildSummary().state)
  }

  @Test
  fun `snapshot loads the index once for all pages`() = runBlocking {
    archive.appendAll((0 until 300).map { event(it, owner = "owner-a", generation = 2) })
    var loads = 0
    archive.indexLoadObserverForTest = { loads += 1 }
    try {
      archive.readPagesSnapshot("owner-a", 2, 50) { true }
    } finally {
      archive.indexLoadObserverForTest = null
    }
    assertEquals(1, loads)
  }
  private fun archiveRoot() = File(context.noBackupFilesDir, "widget-replay-archive/v1")

  private fun indexFile() = File(archiveRoot(), "index.json")

  private fun quarantineFiles() =
    File(archiveRoot(), "quarantine").listFiles().orEmpty().toList()

  private fun event(
    index: Int,
    owner: String,
    generation: Int,
    status: String = "needs-review",
  ) = NanoflowWidgetReplayEvent(
    eventId = "event-$index",
    operationId = "operation-$index",
    kind = "focus-action",
    appWidgetId = 100 + index,
    focusAction = NanoflowWidgetActionFactory.FOCUS_ACTION_COMPLETE,
    taskId = "task-$index",
    ownerDeviceId = owner,
    bindingGeneration = generation,
    status = status,
    appWidgetInstanceId = "instance-$index",
    createdAtMs = index.toLong(),
    updatedAtMs = index.toLong(),
  )
}