package app.nanoflow.host

import android.content.ComponentName
import android.content.Context
import android.content.Intent
import org.xmlpull.v1.XmlPullParser
import androidx.datastore.preferences.core.edit
import androidx.test.core.app.ApplicationProvider
import java.io.File
import java.util.UUID
import kotlinx.coroutines.runBlocking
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
  fun `diagnostics gate only opens for the current owner generation`() = runBlocking {
    context.widgetDataStore.edit { it.clear() }
    try {
      val binding = StoredWidgetBinding("widget-token", "owner-a", 2, "2030-01-01T00:00:00Z")
      val store = NanoflowWidgetReplayStore(context)
      assertFalse(store.hasDiagnosticsForOwner(binding))
      store.persist(event("review", "owner-a", 2, "needs-review"))
      assertTrue(store.hasDiagnosticsForOwner(binding))
      assertFalse(store.hasDiagnosticsForOwner(binding.copy(bindingGeneration = 3)))
      assertFalse(store.hasDiagnosticsForOwner(null))
      store.persist(event("retired", "owner-a", 2, NANOFLOW_WIDGET_REPLAY_RETIRED_OWNER))
      assertTrue(store.hasDiagnosticsForOwner(binding))
    } finally {
      context.widgetDataStore.edit { it.clear() }
    }
  }
}