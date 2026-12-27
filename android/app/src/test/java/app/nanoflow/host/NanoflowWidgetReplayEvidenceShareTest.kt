package app.nanoflow.host

import android.content.ComponentName
import android.content.Context
import android.content.Intent
import org.xmlpull.v1.XmlPullParser
import androidx.datastore.preferences.core.edit
import androidx.datastore.preferences.core.stringPreferencesKey
import kotlinx.serialization.builtins.ListSerializer
import kotlinx.serialization.json.Json
import androidx.test.core.app.ApplicationProvider
import java.io.File
import java.util.UUID
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.runBlocking
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNotEquals
import kotlin.test.assertNull
import kotlin.test.assertTrue

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class NanoflowWidgetReplayEvidenceShareTest {
  private val context: Context = ApplicationProvider.getApplicationContext()

  private fun event(
    operationId: String,
    owner: String,
    generation: Int,
    status: String,
    appWidgetId: Int = 7,
  ) = NanoflowWidgetReplayEvent(
    eventId = "event-$operationId",
    operationId = operationId,
    kind = "focus-action",
    appWidgetId = appWidgetId,
    focusAction = NanoflowWidgetActionFactory.FOCUS_ACTION_COMPLETE,
    taskId = "task-$operationId",
    ownerDeviceId = owner,
    bindingGeneration = generation,
    status = status,
    createdAtMs = 1_000L,
    updatedAtMs = 2_000L,
  )

  private suspend fun writeLiveEvents(events: List<NanoflowWidgetReplayEvent>) {
    val raw = Json.encodeToString(
      ListSerializer(NanoflowWidgetReplayEvent.serializer()),
      events,
    )
    context.widgetDataStore.edit { prefs ->
      prefs[stringPreferencesKey("replay.durableEvents")] = raw
    }
  }
  @Test
  fun `share export keeps only current owner review evidence`() = runBlocking {
    context.widgetDataStore.edit { it.clear() }
    try {
      val store = NanoflowWidgetReplayStore(context)
      store.persist(event("included-live", "owner-a", 2, "needs-review"))
      store.persist(event("excluded-foreign", "owner-b", 2, "needs-review"))
      store.persist(event("excluded-generation", "owner-a", 1, "needs-review"))
      store.persist(event("excluded-pending", "owner-a", 2, "pending"))
      val binding = StoredWidgetBinding("widget-token", "owner-a", 2, "2030-01-01T00:00:00Z")
      val prepared = assertNotNull(
        NanoflowWidgetReplayEvidenceShareExporter.prepareForOwner(context, binding),
      )
      assertEquals("owner-a", prepared.ownerDeviceId)
      assertEquals(2, prepared.bindingGeneration)
      val file = prepared.file
      val text = file.readText()
      assertTrue(text.contains("included-live"))
      assertFalse(text.contains("excluded-foreign"))
      assertFalse(text.contains("excluded-generation"))
      assertFalse(text.contains("excluded-pending"))
      assertFalse(text.contains("widget-token"))
      assertFalse(text.contains("deviceSecret"))
      assertEquals(file.nameWithoutExtension, UUID.fromString(file.nameWithoutExtension).toString())
      assertEquals(
        File(context.cacheDir, NanoflowWidgetReplayEvidenceShareExporter.DIRECTORY_NAME),
        file.parentFile,
      )
      assertTrue(file.delete())
    } finally {
      context.widgetDataStore.edit { it.clear() }
    }
  }

  @Test
  fun `share export pages bounded archive and preserves same operation event ids`() = runBlocking {
    context.widgetDataStore.edit { it.clear() }
    val archive = NanoflowWidgetReplayArchiveStore(context)
    archive.clearForTest()
    try {
      val pageSize = NanoflowWidgetReplayEvidenceShareExporter.ARCHIVE_PAGE_SIZE
      val events = (0 until pageSize + 7).map { index ->
        event("bulk-$index", "owner-a", 2, "needs-review")
      } + event("bulk-0", "owner-a", 2, "needs-review").copy(
        eventId = "duplicate-event",
        updatedAtMs = 3_000L,
      )
      archive.appendAll(events)
      val prepared = assertNotNull(
        NanoflowWidgetReplayEvidenceShareExporter.prepareForOwner(
          context,
          StoredWidgetBinding("widget-token", "owner-a", 2, "2030-01-01T00:00:00Z"),
        ),
      )
      val text = prepared.file.readText()
      assertTrue(text.contains("bulk-0"))
      assertTrue(text.contains("bulk-$pageSize"))
      assertTrue(text.contains("\"eventId\":\"event-bulk-0\""))
      assertTrue(text.contains("\"source\":\"archive\""))
      assertEquals(2, Regex("\"operationId\":\"bulk-0\"").findAll(text).count())
      assertTrue(prepared.file.delete())
    } finally {
      archive.clearForTest()
      context.widgetDataStore.edit { it.clear() }
    }
  }
  @Test
  fun `same event id from live and archive keeps both sources and versions`() = runBlocking {
    context.widgetDataStore.edit { it.clear() }
    val archive = NanoflowWidgetReplayArchiveStore(context)
    archive.clearForTest()
    NanoflowWidgetReplayEvidenceVisibilityIndex.clearForTest(context)
    try {
      val live = event("same-operation", "owner-a", 2, "needs-review").copy(
        eventId = "same-event",
        updatedAtMs = 100L,
      )
      writeLiveEvents(listOf(live))
      archive.appendAll(listOf(live.copy(updatedAtMs = 200L)))
      val prepared = assertNotNull(
        NanoflowWidgetReplayEvidenceShareExporter.prepareForOwner(
          context,
          StoredWidgetBinding("widget-token", "owner-a", 2, "2030-01-01T00:00:00Z"),
        ),
      )
      val text = prepared.file.readText()
      assertEquals(2, Regex("\"eventId\":\"same-event\"").findAll(text).count())
      assertTrue(text.contains("\"source\":\"live\""))
      assertTrue(text.contains("\"source\":\"archive\""))
      assertTrue(text.contains("\"updatedAtMs\":100"))
      assertTrue(text.contains("\"updatedAtMs\":200"))
      assertTrue(prepared.file.delete())
    } finally {
      NanoflowWidgetReplayEvidenceVisibilityIndex.clearForTest(context)
      archive.clearForTest()
      context.widgetDataStore.edit { it.clear() }
    }
  }

  @Test
  fun `legacy corrupt archive remains reachable for partial export and visibility`() = runBlocking {
    context.widgetDataStore.edit { it.clear() }
    val archive = NanoflowWidgetReplayArchiveStore(context)
    archive.clearForTest()
    NanoflowWidgetReplayEvidenceVisibilityIndex.clearForTest(context)
    try {
      context.widgetDataStore.edit { prefs ->
        prefs[stringPreferencesKey("replay.durableArchive")] = "{not-valid-json"
      }
      val binding = StoredWidgetBinding("widget-token", "owner-a", 2, "2030-01-01T00:00:00Z")
      assertTrue(NanoflowWidgetReplayEvidenceVisibilityIndex.refresh(context, binding))
      assertTrue(NanoflowWidgetReplayEvidenceVisibilityIndex.read(context, binding))
      val prepared = assertNotNull(
        NanoflowWidgetReplayEvidenceShareExporter.prepareForOwner(context, binding),
      )
      val text = prepared.file.readText()
      assertTrue(prepared.partial)
      assertTrue(text.contains("\"events\":[]"))
      assertTrue(text.contains("\"partial\":true"))
      assertTrue(text.contains("\"corruptSegments\":["))
      assertTrue(prepared.file.delete())
    } finally {
      NanoflowWidgetReplayEvidenceVisibilityIndex.clearForTest(context)
      archive.clearForTest()
      context.widgetDataStore.edit { it.clear() }
    }
  }
  @Test
  fun `corruption only still produces a partial export file`() = runBlocking {
    context.widgetDataStore.edit { it.clear() }
    val archive = NanoflowWidgetReplayArchiveStore(context)
    archive.clearForTest()
    NanoflowWidgetReplayEvidenceVisibilityIndex.clearForTest(context)
    try {
      archive.appendAll(listOf(event("only-corrupt", "owner-a", 2, "needs-review")))
      val archiveRoot = File(context.noBackupFilesDir, "widget-replay-archive/v1")
      val segment = archiveRoot.listFiles()
        ?.filter { it.isFile && it.name.startsWith("segment-") }
        ?.minByOrNull { it.name }
      assertNotNull(segment)
      segment!!.writeText("{\"bad\":true}")
      val prepared = assertNotNull(
        NanoflowWidgetReplayEvidenceShareExporter.prepareForOwner(
          context,
          StoredWidgetBinding("widget-token", "owner-a", 2, "2030-01-01T00:00:00Z"),
        ),
      )
      val text = prepared.file.readText()
      assertTrue(prepared.partial)
      assertTrue(prepared.omittedArchiveSegments >= 1)
      assertTrue(text.contains("\"events\":[]"))
      assertTrue(text.contains("\"partial\":true"))
      assertTrue(text.contains("\"corruptSegments\":["))
      assertFalse(text.contains(archiveRoot.absolutePath))
      assertTrue(prepared.file.delete())
    } finally {
      NanoflowWidgetReplayEvidenceVisibilityIndex.clearForTest(context)
      archive.clearForTest()
      context.widgetDataStore.edit { it.clear() }
    }
  }

  @Test
  fun `more than five thousand live events are streamed without an export cap`() = runBlocking {
    context.widgetDataStore.edit { it.clear() }
    val archive = NanoflowWidgetReplayArchiveStore(context)
    archive.clearForTest()
    NanoflowWidgetReplayEvidenceVisibilityIndex.clearForTest(context)
    try {
      val events = (0 until 5_001).map { index ->
        event("bulk-$index", "owner-a", 2, "needs-review").copy(eventId = "bulk-event-$index")
      }
      writeLiveEvents(events)
      val prepared = assertNotNull(
        NanoflowWidgetReplayEvidenceShareExporter.prepareForOwner(
          context,
          StoredWidgetBinding("widget-token", "owner-a", 2, "2030-01-01T00:00:00Z"),
        ),
      )
      val text = prepared.file.readText()
      assertTrue(Regex("\"eventId\":\"bulk-event-").findAll(text).count() >= 5_001)
      assertFalse(prepared.partial)
      assertTrue(prepared.file.delete())
    } finally {
      NanoflowWidgetReplayEvidenceVisibilityIndex.clearForTest(context)
      archive.clearForTest()
      context.widgetDataStore.edit { it.clear() }
    }
  }
  @Test
  fun `share export keeps healthy events and marks corrupt archive partial`() = runBlocking {
    context.widgetDataStore.edit { it.clear() }
    val archive = NanoflowWidgetReplayArchiveStore(context)
    archive.clearForTest()
    NanoflowWidgetReplayEvidenceVisibilityIndex.clearForTest(context)
    try {
      archive.appendAll(listOf(event("corrupt-first", "owner-a", 2, "needs-review")))
      val archiveRoot = File(context.noBackupFilesDir, "widget-replay-archive/v1")
      val corruptSegment = archiveRoot.listFiles()
        ?.filter { it.isFile && it.name.startsWith("segment-") }
        ?.minByOrNull { it.name }
      assertNotNull(corruptSegment)
      corruptSegment!!.writeText("{\"bad\":true}")
      archive.appendAll(listOf(event("healthy-after-corrupt", "owner-a", 2, "needs-review")))

      val prepared = assertNotNull(
        NanoflowWidgetReplayEvidenceShareExporter.prepareForOwner(
          context,
          StoredWidgetBinding("widget-token", "owner-a", 2, "2030-01-01T00:00:00Z"),
        ),
      )
      val text = prepared.file.readText()
      assertTrue(prepared.partial)
      assertEquals(1, prepared.omittedArchiveSegments)
      assertTrue(text.contains("healthy-after-corrupt"))
      assertTrue(text.contains("\"partial\":true"))
      assertTrue(prepared.file.delete())
    } finally {
      NanoflowWidgetReplayEvidenceVisibilityIndex.clearForTest(context)
      archive.clearForTest()
      context.widgetDataStore.edit { it.clear() }
    }
  }
  @Test
  fun `share export skips foreign or non-review evidence`() = runBlocking {
    context.widgetDataStore.edit { it.clear() }
    try {
      val store = NanoflowWidgetReplayStore(context)
      store.persist(event("foreign", "owner-b", 2, "needs-review"))
      store.persist(event("pending", "owner-a", 2, "pending"))
      val binding = StoredWidgetBinding("widget-token", "owner-a", 2, "2030-01-01T00:00:00Z")
      assertNull(NanoflowWidgetReplayEvidenceShareExporter.prepareForOwner(context, binding))
      assertNull(NanoflowWidgetReplayEvidenceShareExporter.prepareForOwner(context, null))
    } finally {
      context.widgetDataStore.edit { it.clear() }
    }
  }

  @Test
  fun `binding change invalidates a prepared share file`() {
    val prepared = NanoflowWidgetReplayEvidenceShareFile(File("evidence.json"), "owner-a", 2)
    assertTrue(
      NanoflowWidgetReplayEvidenceShareExporter.bindingMatches(
        prepared,
        StoredWidgetBinding("widget-token", "owner-a", 2, "2030-01-01T00:00:00Z"),
      ),
    )
    assertFalse(
      NanoflowWidgetReplayEvidenceShareExporter.bindingMatches(
        prepared,
        StoredWidgetBinding("widget-token", "owner-a", 3, "2030-01-01T00:00:00Z"),
      ),
    )
    assertFalse(
      NanoflowWidgetReplayEvidenceShareExporter.bindingMatches(
        prepared,
        StoredWidgetBinding("widget-token", "owner-b", 2, "2030-01-01T00:00:00Z"),
      ),
    )
    assertFalse(NanoflowWidgetReplayEvidenceShareExporter.bindingMatches(prepared, null))
  }

  @Test
  fun `ttl cleanup removes only expired uuid evidence files`() {
    val directory = File(context.cacheDir, "ttl-" + UUID.randomUUID())
    assertTrue(directory.mkdirs())
    val now = 10_000_000_000L
    val stale = File(directory, UUID.randomUUID().toString() + ".json").apply {
      writeText("stale")
      setLastModified(now - NanoflowWidgetReplayEvidenceShareExporter.TTL_MS - 1)
    }
    val fresh = File(directory, UUID.randomUUID().toString() + ".json").apply {
      writeText("fresh")
      setLastModified(now - 1_000L)
    }
    val staleBackup = File(directory, stale.name + ".bak").apply {
      writeText("stale-backup")
      setLastModified(now - NanoflowWidgetReplayEvidenceShareExporter.TTL_MS - 1)
    }
    val unrelated = File(directory, "keep.txt").apply {
      writeText("keep")
      setLastModified(now - NanoflowWidgetReplayEvidenceShareExporter.TTL_MS - 1)
    }
    NanoflowWidgetReplayEvidenceShareExporter.cleanupStaleFiles(directory, now)
    assertFalse(stale.exists())
    assertFalse(staleBackup.exists())
    assertTrue(fresh.exists())
    assertTrue(unrelated.exists())
    assertTrue(directory.deleteRecursively())
  }

  @Test
  fun `share activity is not exported and provider exposes only the evidence cache path`() {
    val info = context.packageManager.getActivityInfo(
      ComponentName(context, NanoflowWidgetEvidenceShareActivity::class.java),
      0,
    )
    assertFalse(info.exported)

    val provider = context.packageManager.resolveContentProvider(
      context.packageName + ".fileprovider",
      0,
    )
    assertNotNull(provider)
    assertFalse(provider.exported)

    val parser = context.resources.getXml(R.xml.nanoflow_twa_filepaths)
    val roots = mutableListOf<Pair<String, String>>()
    var event = parser.eventType
    while (event != XmlPullParser.END_DOCUMENT) {
      if (event == XmlPullParser.START_TAG) {
        val name = parser.getAttributeValue(null, "name").orEmpty()
        val path = parser.getAttributeValue(null, "path").orEmpty()
        roots += name to path
      }
      event = parser.next()
    }
    assertTrue(roots.contains("widget_evidence" to "widget_evidence/"))
    assertTrue(roots.contains("twa_splash" to "twa_splash/"))
  }

  @Test
  fun `diagnostic pending intent targets the non-exported share activity`() {
    val pending = NanoflowWidgetEvidenceShareActivity.pendingIntent(context, 42)
    val shadow = org.robolectric.Shadows.shadowOf(pending)
    val saved = shadow.savedIntent
    assertEquals(
      ComponentName(context, NanoflowWidgetEvidenceShareActivity::class.java),
      saved.component,
    )
    assertEquals(42, saved.getIntExtra(NanoflowWidgetReceiver.EXTRA_APP_WIDGET_ID, -1))
    assertTrue(saved.flags and Intent.FLAG_ACTIVITY_NEW_TASK != 0)
    assertTrue(shadow.isActivity)
  }

  @Test
  fun `share intent grants read access to a single clip uri`() {
    val uri = android.net.Uri.parse("content://${context.packageName}.fileprovider/widget_evidence/sample.json")
    val intent = NanoflowWidgetEvidenceShareActivity.buildShareIntent(context, uri)
    assertEquals(Intent.ACTION_SEND, intent.action)
    assertEquals("application/json", intent.type)
    assertEquals(uri, intent.getParcelableExtra(Intent.EXTRA_STREAM))
    assertEquals(uri, intent.clipData?.getItemAt(0)?.uri)
    assertTrue(intent.flags and Intent.FLAG_GRANT_READ_URI_PERMISSION != 0)
    assertEquals(0, intent.flags and Intent.FLAG_GRANT_WRITE_URI_PERMISSION)
  }

  @Test
  fun `debug synthetic fixture seeds and clears without network`() = runBlocking {
    context.widgetDataStore.edit { it.clear() }
    val secure = context.getSharedPreferences("synthetic-fixture-test", Context.MODE_PRIVATE)
    secure.edit().clear().commit()
    try {
      assertTrue(NanoflowWidgetSyntheticFixture.seed(context, secure))
      val store = NanoflowWidgetStore(context, secure)
      assertEquals(NanoflowWidgetSyntheticFixture.OWNER_DEVICE_ID, store.readBinding()?.deviceId)
      assertEquals(NanoflowWidgetSyntheticFixture.BINDING_GENERATION, store.readBinding()?.bindingGeneration)

      val prepared = assertNotNull(
        NanoflowWidgetReplayEvidenceShareExporter.prepareForOwner(context, store.readBinding()),
      )
      val text = prepared.file.readText()
      assertTrue(text.contains(NanoflowWidgetSyntheticFixture.OPERATION_ID))
      assertFalse(text.contains(NanoflowWidgetSyntheticFixture.WIDGET_TOKEN))
      assertTrue(prepared.file.delete())

      NanoflowWidgetSyntheticFixture.clear(context, secure)
      assertNull(NanoflowWidgetStore(context, secure).readBinding())
    } finally {
      context.widgetDataStore.edit { it.clear() }
      secure.edit().clear().commit()
    }
  }
  @Test
  fun `diagnostic overflow is visible only when requested in focus and gate layouts`() {
    for (gate in listOf(false, true)) {
      val model = renderModel(gate)
      val hidden = NanoflowWidgetRenderer.render(context, 7, model, showReplayDiagnostics = false)
        .apply(context, android.widget.FrameLayout(context))
      val hiddenChip = assertNotNull(hidden.findViewById<android.view.View>(R.id.nano_widget_replay_diagnostic))
      assertEquals(android.view.View.GONE, hiddenChip.visibility)

      val shown = NanoflowWidgetRenderer.render(context, 7, model, showReplayDiagnostics = true)
        .apply(context, android.widget.FrameLayout(context))
      val chip = assertNotNull(shown.findViewById<android.view.View>(R.id.nano_widget_replay_diagnostic))
      assertEquals(android.view.View.VISIBLE, chip.visibility)
      assertEquals(context.getString(R.string.nanoflow_widget_evidence_share_action), chip.contentDescription)
      assertTrue(chip.hasOnClickListeners())
    }
  }

  @Test
  fun `diagnostic touch target is at least 44dp in large focus gate and compact layouts`() {
    val models = listOf(
      renderModel(false),
      renderModel(true),
      renderModel(false).copy(sizeTier = WidgetSizeTier.SMALL),
      renderModel(false).copy(showSetup = true),
    )
    for (model in models) {
      val root = NanoflowWidgetRenderer.render(context, 7, model, showReplayDiagnostics = true)
        .apply(context, android.widget.FrameLayout(context))
      val chip = assertNotNull(root.findViewById<android.view.View>(R.id.nano_widget_replay_diagnostic))
      chip.measure(
        android.view.View.MeasureSpec.makeMeasureSpec(0, android.view.View.MeasureSpec.UNSPECIFIED),
        android.view.View.MeasureSpec.makeMeasureSpec(0, android.view.View.MeasureSpec.UNSPECIFIED),
      )
      val minimumTouchPx = 44 * context.resources.displayMetrics.density
      assertTrue(
        chip.layoutParams.width >= minimumTouchPx || chip.measuredWidth >= minimumTouchPx,
        "diagnostic width params=${chip.layoutParams.width} measured=${chip.measuredWidth}",
      )
      assertTrue(
        chip.layoutParams.height >= minimumTouchPx || chip.measuredHeight >= minimumTouchPx,
        "diagnostic height params=${chip.layoutParams.height} measured=${chip.measuredHeight}",
      )
      assertEquals(android.view.View.VISIBLE, chip.visibility)
      assertTrue(chip.hasOnClickListeners())
    }
  }

  @Test
  fun `Focus tabs carry the current order in the launcher update`() {
    val a = WidgetTaskCard("task-a", "Alpha", null, isMain = true)
    val b = WidgetTaskCard("task-b", "Beta", null, isMain = false)
    val model = renderModel(false).copy(tasks = listOf(a, b), focusSessionId = "session-a")
    val factory = NanoflowWidgetActionFactory(context, 391, NanoflowWidgetActionFactory.LIST_KIND_TABS)
    val original = factory.buildFocusCollection(model)
    val reordered = factory.buildFocusCollection(model.copy(tasks = listOf(b, a)))
    val first = reordered.getItemView(0).apply(context, android.widget.FrameLayout(context))
    assertEquals("Beta", first.findViewById<android.widget.TextView>(R.id.nano_widget_tab_label).text.toString())
    assertEquals(original.getItemId(1), reordered.getItemId(0))
  }

  @Test
  fun `wait presets travel inside the launcher update`() {
    val task = WidgetTaskCard("task-a", "Task A", null, isMain = true)
    val model = renderModel(false).copy(tasks = listOf(task), focusSessionId = "session-a")
    val factory = NanoflowWidgetActionFactory(context, 391, NanoflowWidgetActionFactory.LIST_KIND_FOCUS_WAIT_PRESETS)
    assertEquals(0, factory.buildFocusCollection(model).itemCount)
    val items = factory.buildFocusCollection(model.copy(focusWaitMenuOpen = true))
    assertEquals(4, items.itemCount)
    val row = items.getItemView(0).apply(context, android.widget.FrameLayout(context))
    val label = row.findViewById<android.widget.TextView>(R.id.nano_widget_focus_action_label)
    assertEquals(context.getString(R.string.nanoflow_widget_focus_wait_5m_short), label.text.toString())
  }

  @Test
  fun `focus collection changes its host signature when the task slots change`() {
    val a = WidgetTaskCard("task-a", "Task A", null, isMain = true)
    val b = WidgetTaskCard("task-b", "Task B", null, isMain = false)
    val model = renderModel(false).copy(tasks = listOf(a, b), focusSessionId = "session-a")
    val signature = NanoflowWidgetRenderer.resolveLayoutSignature(model)
    assertNotEquals(signature, NanoflowWidgetRenderer.resolveLayoutSignature(model.copy(tasks = listOf(b, a))))
    assertNotEquals(signature, NanoflowWidgetRenderer.resolveLayoutSignature(model.copy(focusSessionId = "session-b")))
    assertNotEquals(signature, NanoflowWidgetRenderer.resolveLayoutSignature(model.copy(tasks = listOf(a, b.copy(waitExpired = true)))))
    assertEquals(signature, NanoflowWidgetRenderer.resolveLayoutSignature(model.copy(statusLine = "Updated just now")))
    assertNotEquals(signature, NanoflowWidgetRenderer.resolveLayoutSignature(model.copy(focusWaitMenuOpen = true)))
  }

  @Test
  fun `diagnostic visibility participates in the full-update layout signature`() {
    assertNotEquals(
      NanoflowWidgetRenderer.resolveLayoutSignature(renderModel(false), false),
      NanoflowWidgetRenderer.resolveLayoutSignature(renderModel(false), true),
    )
    assertNotEquals(
      NanoflowWidgetRenderer.resolveLayoutSignature(renderModel(true), false),
      NanoflowWidgetRenderer.resolveLayoutSignature(renderModel(true), true),
    )
    assertNotEquals(
      NanoflowWidgetRenderer.resolveLayoutSignature(renderModel(false).copy(sizeTier = WidgetSizeTier.SMALL), false),
      NanoflowWidgetRenderer.resolveLayoutSignature(renderModel(false).copy(sizeTier = WidgetSizeTier.SMALL), true),
    )
    assertNotEquals(
      NanoflowWidgetRenderer.resolveLayoutSignature(renderModel(false).copy(showSetup = true), false),
      NanoflowWidgetRenderer.resolveLayoutSignature(renderModel(false).copy(showSetup = true), true),
    )
  }
  @Test
  fun `segment metadata sanitizes paths hashes and reasons`() {
    assertEquals("segment-1.json", NanoflowWidgetReplayEvidenceShareExporter.sanitizeSegmentName("/data/user/0/segment-1.json"))
    assertEquals("redacted", NanoflowWidgetReplayEvidenceShareExporter.sanitizeSegmentName("../../"))
    assertNull(NanoflowWidgetReplayEvidenceShareExporter.sanitizeRelativePath("/absolute/path"))
    assertNull(NanoflowWidgetReplayEvidenceShareExporter.sanitizeRelativePath("quarantine/../secret"))
    assertEquals("quarantine/segment-1.json.corrupt", NanoflowWidgetReplayEvidenceShareExporter.sanitizeRelativePath("quarantine\\segment-1.json.corrupt"))
    assertEquals("bad-path", NanoflowWidgetReplayEvidenceShareExporter.sanitizeReason("bad path"))
    assertEquals("corrupt", NanoflowWidgetReplayEvidenceShareExporter.sanitizeReason("!!!"))
    assertNull(NanoflowWidgetReplayEvidenceShareExporter.sanitizeSha256("not-a-hash"))
    assertEquals("a".repeat(64), NanoflowWidgetReplayEvidenceShareExporter.sanitizeSha256("A".repeat(64)))
  }
  @Test
  fun `last error export uses stable allowlist codes only`() {
    assertNull(NanoflowWidgetReplayEvidenceShareExporter.sanitizeLastErrorCode(null))
    assertEquals(
      NANOFLOW_WIDGET_REPLAY_RETIRED_OWNER,
      NanoflowWidgetReplayEvidenceShareExporter.sanitizeLastErrorCode(
        "owner or binding generation changed before replay",
      ),
    )
    assertEquals(
      "http-429",
      NanoflowWidgetReplayEvidenceShareExporter.sanitizeLastErrorCode("HTTP 429"),
    )
    assertEquals(
      "unclassified",
      NanoflowWidgetReplayEvidenceShareExporter.sanitizeLastErrorCode(
        "token=abc123 https://example.test/fail",
      ),
    )
  }

  @Test
  fun `abort cleanup removes json bak and new siblings`() {
    val directory = File(context.cacheDir, "abort-" + UUID.randomUUID())
    assertTrue(directory.mkdirs())
    val base = File(directory, UUID.randomUUID().toString() + ".json")
    listOf("", ".bak", ".new").forEach { suffix -> File(base.path + suffix).writeText("x") }
    NanoflowWidgetReplayEvidenceShareExporter.discard(base)
    assertFalse(base.exists())
    assertFalse(File(base.path + ".bak").exists())
    assertFalse(File(base.path + ".new").exists())
    assertTrue(directory.deleteRecursively())
  }

  @Test
  fun `proactive cleanup removes expired evidence on refresh path`() = runBlocking {
    val directory = File(context.cacheDir, NanoflowWidgetReplayEvidenceShareExporter.DIRECTORY_NAME)
    directory.mkdirs()
    val stale = File(directory, UUID.randomUUID().toString() + ".json").apply {
      writeText("stale")
      setLastModified(System.currentTimeMillis() - NanoflowWidgetReplayEvidenceShareExporter.TTL_MS - 1)
    }
    NanoflowWidgetReplayEvidenceShareExporter.cleanupStale(context)
    assertFalse(stale.exists())
  }

  private fun renderModel(gate: Boolean): WidgetRenderModel = WidgetRenderModel(
    modeLabel = if (gate) "大门" else "专注",
    statusBadge = null,
    title = if (gate) "待处理" else "当前任务",
    supportingLine = null,
    metricsLine = null,
    statusLine = "刚刚",
    primaryActionLabel = "打开",
    primaryAction = WidgetPrimaryAction.OPEN_WORKSPACE,
    tone = if (gate) WidgetVisualTone.GATE else WidgetVisualTone.FOCUS,
    dockCount = 0,
    blackBoxCount = if (gate) 1 else 0,
    showStatCards = false,
    isGateMode = gate,
    showGatePager = false,
    gatePageIndicator = null,
    canPageBackward = false,
    canPageForward = false,
    compact = false,
    sizeTier = WidgetSizeTier.LARGE,
    showSetup = false,
    showAuthRequired = false,
    showUntrusted = false,
    displayedGateEntryId = if (gate) "entry-1" else null,
    displayedGateEntryIsActionable = gate,
    contentCards = if (gate) {
      listOf(WidgetContentCard(title = "待处理"))
    } else {
      listOf(WidgetContentCard(title = "当前任务"))
    },
  )

  @Test
  fun `visibility sidecar stays current-owner scoped without scanning on read`() = runBlocking {
    context.widgetDataStore.edit { it.clear() }
    val archive = NanoflowWidgetReplayArchiveStore(context)
    archive.clearForTest()
    NanoflowWidgetReplayEvidenceVisibilityIndex.clearForTest(context)
    try {
      val binding = StoredWidgetBinding("widget-token", "owner-a", 2, "2030-01-01T00:00:00Z")
      val store = NanoflowWidgetReplayStore(context)
      store.persist(event("review", "owner-a", 2, "needs-review"))
      assertFalse(NanoflowWidgetReplayEvidenceVisibilityIndex.read(context, binding))
      assertTrue(NanoflowWidgetReplayEvidenceVisibilityIndex.refresh(context, binding))
      assertTrue(NanoflowWidgetReplayEvidenceVisibilityIndex.read(context, binding))
      assertFalse(NanoflowWidgetReplayEvidenceVisibilityIndex.read(context, binding.copy(bindingGeneration = 3)))
      assertFalse(NanoflowWidgetReplayEvidenceVisibilityIndex.read(context, null))
      store.persist(event("retired", "owner-a", 2, NANOFLOW_WIDGET_REPLAY_RETIRED_OWNER))
      NanoflowWidgetReplayEvidenceVisibilityIndex.clearForTest(context)
      val latch = CountDownLatch(1)
      NanoflowWidgetReplayEvidenceVisibilityIndex.refreshAsync(context, binding) { latch.countDown() }
      assertTrue(latch.await(5, TimeUnit.SECONDS))
      assertTrue(NanoflowWidgetReplayEvidenceVisibilityIndex.read(context, binding))
    } finally {
      NanoflowWidgetReplayEvidenceVisibilityIndex.clearForTest(context)
      archive.clearForTest()
      context.widgetDataStore.edit { it.clear() }
    }
  }
}
