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

/**
 * App-private support diagnostic projection. It contains operation identities and owner fences
 * needed to explain retired or needs-review events, but no widget token or device secret.
 * It is not a user-facing export and is never uploaded or exposed through a web URL.
 */
internal object NanoflowWidgetReplayEvidenceExporter {
  internal const val FILE_NAME = "nanoflow-widget-replay-evidence.json"
  internal var storeFactoryForTest: ((Context) -> NanoflowWidgetStore)? = null
  private val exportMutex = Mutex()
  private val json = Json {
    encodeDefaults = true
    prettyPrint = false
  }

  suspend fun exportIfNeeded(context: Context): File? = exportMutex.withLock {
    withContext(Dispatchers.IO) {
      val appContext = context.applicationContext
      val store = NanoflowWidgetReplayStore(appContext)
      val binding = (storeFactoryForTest?.invoke(appContext) ?: NanoflowWidgetStore(appContext)).readBinding()
      val snapshot = store.readEvidenceSnapshot()
      val allEvents = snapshot.live + snapshot.archive
      val relevant = allEvents.any {
        it.status == "needs-review" || it.status == NANOFLOW_WIDGET_REPLAY_RETIRED_OWNER
      }
      if (!relevant) return@withContext null
      val groups = allEvents
        .groupBy { it.ownerDeviceId to it.bindingGeneration }
        .toSortedMap(compareBy({ it.first }, { it.second }))
        .map { (owner, _) ->
          NanoflowWidgetReplayEvidenceOwnerGroup(
            ownerDeviceId = owner.first,
            bindingGeneration = owner.second,
            live = snapshot.live.filter { it.ownerDeviceId == owner.first && it.bindingGeneration == owner.second },
            archive = snapshot.archive.filter { it.ownerDeviceId == owner.first && it.bindingGeneration == owner.second },
          )
        }
      val payload = NanoflowWidgetReplayEvidenceExport(
        generatedAtMs = System.currentTimeMillis(),
        activeOwnerDeviceId = binding?.deviceId,
        activeBindingGeneration = binding?.bindingGeneration,
        ownerGroups = groups,
      )
      val text = json.encodeToString(NanoflowWidgetReplayEvidenceExport.serializer(), payload)
      val target = File(appContext.filesDir, FILE_NAME)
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
      NanoflowWidgetTelemetry.info(
        "widget_replay_evidence_exported",
        mapOf(
          "file" to target.name,
          "groupCount" to groups.size,
          "liveCount" to snapshot.live.size,
          "archiveCount" to snapshot.archive.size,
          "retiredCount" to allEvents.count { it.status == NANOFLOW_WIDGET_REPLAY_RETIRED_OWNER },
          "needsReviewCount" to allEvents.count { it.status == "needs-review" },
        ),
      )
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
}
