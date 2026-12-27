package app.nanoflow.host

import android.content.Context
import android.util.AtomicFile
import java.io.File
import java.io.FileOutputStream
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json

@Serializable
internal data class NanoflowWidgetReplayEvidenceOwnerGroup(
  val ownerDeviceId: String,
  val bindingGeneration: Int,
  val live: List<NanoflowWidgetReplayEvent>,
  val archive: List<NanoflowWidgetReplayEvent>,
)

@Serializable
internal data class NanoflowWidgetReplayEvidenceExport(
  val schemaVersion: Int = 1,
  val restorable: Boolean = false,
  val generatedAtMs: Long,
  val activeOwnerDeviceId: String?,
  val activeBindingGeneration: Int?,
  val ownerGroups: List<NanoflowWidgetReplayEvidenceOwnerGroup>,
)

/** Schema 2 partial support evidence. It is never a restore package. */
@Serializable
internal data class NanoflowWidgetReplayEvidencePartialExport(
  val schemaVersion: Int = 2,
  val restorable: Boolean = false,
  val partial: Boolean = true,
  val generatedAtMs: Long,
  val activeOwnerDeviceId: String?,
  val activeBindingGeneration: Int?,
  val generation: String,
  val archiveState: String,
  val corruptSegments: List<NanoflowWidgetReplayArchiveCorruptSegment>,
  val ownerGroups: List<NanoflowWidgetReplayEvidenceOwnerGroup>,
)

/**
 * App-private support diagnostic projection. It contains operation identities and owner fences
 * needed to explain retired or needs-review events, but no widget token or device secret.
 * It is not a user-facing export and is never uploaded or exposed through a web URL.
 *
 * Complete evidence is written to [FILE_NAME]. If any archive segment is corrupt or the
 * archive snapshot is not current, [PARTIAL_FILE_NAME] is written instead and the previous
 * complete support file is left untouched. The support JSON is materialized in memory; this
 * diagnostics path is O(events) memory and is not used by replay or business writes.
 */
internal object NanoflowWidgetReplayEvidenceExporter {
  internal const val FILE_NAME = "nanoflow-widget-replay-evidence.json"
  internal const val PARTIAL_FILE_NAME = "nanoflow-widget-replay-evidence.partial.json"
  internal var storeFactoryForTest: ((Context) -> NanoflowWidgetStore)? = null
  private val exportMutex = Mutex()
  private val json = Json {
    encodeDefaults = true
    prettyPrint = false
    ignoreUnknownKeys = true
  }

  suspend fun exportIfNeeded(context: Context): File? = exportMutex.withLock {
    withContext(Dispatchers.IO) {
      val appContext = context.applicationContext
      val store = NanoflowWidgetReplayStore(appContext)
      val binding = (storeFactoryForTest?.invoke(appContext) ?: NanoflowWidgetStore(appContext)).readBinding()

      val live = ArrayList<NanoflowWidgetReplayEvent>()
      val archive = ArrayList<NanoflowWidgetReplayEvent>()
      val corruptSegments = LinkedHashMap<String, NanoflowWidgetReplayArchiveCorruptSegment>()
      fun registerCorrupt(segments: Iterable<NanoflowWidgetReplayArchiveCorruptSegment>) {
        segments.forEach { segment ->
          val key = "${segment.name}|${segment.sha256Hex.orEmpty()}|${segment.byteLength}"
          corruptSegments.putIfAbsent(key, segment)
        }
      }

      val summary = store.readEvidencePagesSnapshot(
        ownerDeviceId = null,
        bindingGeneration = null,
        pageSize = 100,
        consumeLive = { live += it },
      ) { page ->
        archive += page.events
        registerCorrupt(page.corruptSegments)
        true
      }
      registerCorrupt(summary.corruptSegments)

      val allEvents = live + archive
      val relevant = allEvents.any {
        it.status == "needs-review" || it.status == NANOFLOW_WIDGET_REPLAY_RETIRED_OWNER
      }
      if (!relevant && corruptSegments.isEmpty()) return@withContext null

      val liveByOwner = live.groupBy { it.ownerDeviceId to it.bindingGeneration }
      val archiveByOwner = archive.groupBy { it.ownerDeviceId to it.bindingGeneration }
      val ownerKeys = (liveByOwner.keys + archiveByOwner.keys)
        .sortedWith(compareBy({ it.first }, { it.second }))
      val groups = ownerKeys.map { owner ->
        NanoflowWidgetReplayEvidenceOwnerGroup(
          ownerDeviceId = owner.first,
          bindingGeneration = owner.second,
          live = liveByOwner[owner].orEmpty(),
          archive = archiveByOwner[owner].orEmpty(),
        )
      }

      val partial = corruptSegments.isNotEmpty() || summary.state != "current"
      val target = File(
        appContext.filesDir,
        if (partial) PARTIAL_FILE_NAME else FILE_NAME,
      )
      if (partial) {
        val payload = NanoflowWidgetReplayEvidencePartialExport(
          generatedAtMs = System.currentTimeMillis(),
          activeOwnerDeviceId = binding?.deviceId,
          activeBindingGeneration = binding?.bindingGeneration,
          generation = summary.generation,
          archiveState = summary.state,
          corruptSegments = corruptSegments.values.toList(),
          ownerGroups = groups,
        )
        if (!hasSamePartialContent(target, payload)) {
          writeAtomic(target, json.encodeToString(NanoflowWidgetReplayEvidencePartialExport.serializer(), payload))
          NanoflowWidgetTelemetry.info(
            "widget_replay_evidence_exported_partial",
            mapOf(
              "file" to target.name,
              "groupCount" to groups.size,
              "liveCount" to live.size,
              "archiveCount" to archive.size,
              "corruptCount" to corruptSegments.size,
              "archiveState" to summary.state,
            ),
          )
        }
        return@withContext target
      }

      val payload = NanoflowWidgetReplayEvidenceExport(
        generatedAtMs = System.currentTimeMillis(),
        activeOwnerDeviceId = binding?.deviceId,
        activeBindingGeneration = binding?.bindingGeneration,
        ownerGroups = groups,
      )
      if (!hasSameCompleteContent(target, payload)) {
        writeAtomic(target, json.encodeToString(NanoflowWidgetReplayEvidenceExport.serializer(), payload))
        NanoflowWidgetTelemetry.info(
          "widget_replay_evidence_exported",
          mapOf(
            "file" to target.name,
            "groupCount" to groups.size,
            "liveCount" to live.size,
            "archiveCount" to archive.size,
            "retiredCount" to allEvents.count { it.status == NANOFLOW_WIDGET_REPLAY_RETIRED_OWNER },
            "needsReviewCount" to allEvents.count { it.status == "needs-review" },
          ),
        )
      }
      // A successful complete export supersedes an older partial support file.
      runCatching { File(appContext.filesDir, PARTIAL_FILE_NAME).delete() }
      target
    }
  }

  suspend fun exportAfterWork(context: Context) {
    try {
      exportIfNeeded(context)
    } catch (error: CancellationException) {
      throw error
    } catch (_: Throwable) {
      // Diagnostic export is best-effort and must not change the business result.
    }
  }

  private fun hasSamePartialContent(
    target: File,
    payload: NanoflowWidgetReplayEvidencePartialExport,
  ): Boolean = hasSameContent(target) { raw ->
    json.decodeFromString(NanoflowWidgetReplayEvidencePartialExport.serializer(), raw)
      .copy(generatedAtMs = 0) == payload.copy(generatedAtMs = 0)
  }

  private fun hasSameCompleteContent(
    target: File,
    payload: NanoflowWidgetReplayEvidenceExport,
  ): Boolean = hasSameContent(target) { raw ->
    json.decodeFromString(NanoflowWidgetReplayEvidenceExport.serializer(), raw)
      .copy(generatedAtMs = 0) == payload.copy(generatedAtMs = 0)
  }

  private inline fun hasSameContent(target: File, matches: (String) -> Boolean): Boolean {
    if (!target.isFile) return false
    val raw = runCatching { target.readText() }.getOrNull() ?: return false
    return runCatching { matches(raw) }.getOrDefault(false)
  }

  private fun writeAtomic(target: File, text: String) {
    val atomicFile = AtomicFile(target)
    var stream: FileOutputStream? = null
    try {
      stream = atomicFile.startWrite()
      stream.write(text.toByteArray(Charsets.UTF_8))
      atomicFile.finishWrite(stream)
      stream = null
    } catch (error: Throwable) {
      stream?.let { runCatching { atomicFile.failWrite(it) } }
      throw error
    }
  }
}