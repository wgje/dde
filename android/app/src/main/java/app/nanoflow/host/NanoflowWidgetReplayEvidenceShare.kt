package app.nanoflow.host

import android.content.Context
import android.util.AtomicFile
import java.io.File
import java.io.FileOutputStream
import java.util.UUID
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json

/**
 * User-facing share document for permanent needs-review / retired-owner evidence.
 *
 * It carries operation identities and owner fences only. Widget tokens, device secrets and
 * push credentials never enter this document, and the file is never uploaded by the app.
 */
@Serializable
internal data class NanoflowWidgetReplayEvidenceShareDocument(
  val schemaVersion: Int = 2,
  val restorable: Boolean = false,
  val generatedAtMs: Long,
  val ownerDeviceId: String,
  val bindingGeneration: Int,
  val events: List<NanoflowWidgetReplayEvidenceShareEvent>,
)

@Serializable
internal data class NanoflowWidgetReplayEvidenceShareEvent(
  val operationId: String,
  val status: String,
  val kind: String,
  val appWidgetId: Int,
  val appWidgetInstanceId: String? = null,
  val lastError: String? = null,
  val createdAtMs: Long,
  val updatedAtMs: Long,
)

internal data class NanoflowWidgetReplayEvidenceShareFile(
  val file: File,
  val ownerDeviceId: String,
  val bindingGeneration: Int,
)

internal object NanoflowWidgetReplayEvidenceShareExporter {
  internal const val DIRECTORY_NAME = "widget_evidence"
  internal const val TTL_MS: Long = 24L * 60L * 60L * 1000L
  private val uuidPattern = Regex(
    "^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$",
  )
  private val exportMutex = Mutex()
  private val json = Json {
    encodeDefaults = true
    prettyPrint = false
  }

  /** Test seam: production reads the binding through [NanoflowWidgetStore]. */
  internal var bindingReaderForTest: (suspend (Context) -> StoredWidgetBinding?)? = null

  internal fun isShareRelevant(status: String): Boolean =
    status == "needs-review" || status == NANOFLOW_WIDGET_REPLAY_RETIRED_OWNER

  internal fun bindingMatches(
    prepared: NanoflowWidgetReplayEvidenceShareFile,
    binding: StoredWidgetBinding?,
  ): Boolean = binding != null &&
    binding.deviceId == prepared.ownerDeviceId &&
    binding.bindingGeneration == prepared.bindingGeneration

  suspend fun prepareCurrentOwner(
    context: Context,
    nowMs: Long = System.currentTimeMillis(),
  ): NanoflowWidgetReplayEvidenceShareFile? {
    val appContext = context.applicationContext
    val binding = (bindingReaderForTest?.invoke(appContext) ?: NanoflowWidgetStore(appContext).readBinding())
    return prepareForOwner(appContext, binding, nowMs)
  }

  suspend fun prepareForOwner(
    context: Context,
    binding: StoredWidgetBinding?,
    nowMs: Long = System.currentTimeMillis(),
  ): NanoflowWidgetReplayEvidenceShareFile? = exportMutex.withLock {
    withContext(Dispatchers.IO) {
      if (binding == null) return@withContext null
      val appContext = context.applicationContext
      val snapshot = NanoflowWidgetReplayStore(appContext).readEvidenceSnapshot()
      val events = (snapshot.live + snapshot.archive)
        .asSequence()
        .filter {
          it.ownerDeviceId == binding.deviceId &&
            it.bindingGeneration == binding.bindingGeneration &&
            isShareRelevant(it.status)
        }
        .sortedWith(compareBy({ it.createdAtMs }, { it.operationId }))
        .distinctBy { it.operationId }
        .map {
          NanoflowWidgetReplayEvidenceShareEvent(
            operationId = it.operationId,
            status = it.status,
            kind = it.kind,
            appWidgetId = it.appWidgetId,
            appWidgetInstanceId = it.appWidgetInstanceId,
            lastError = it.lastError,
            createdAtMs = it.createdAtMs,
            updatedAtMs = it.updatedAtMs,
          )
        }
        .toList()
      if (events.isEmpty()) return@withContext null

      val directory = File(appContext.cacheDir, DIRECTORY_NAME)
      if (!directory.exists() && !directory.mkdirs()) return@withContext null
      cleanupStaleFiles(directory, nowMs)

      val target = File(directory, "${UUID.randomUUID()}.json")
      val document = NanoflowWidgetReplayEvidenceShareDocument(
        generatedAtMs = nowMs,
        ownerDeviceId = binding.deviceId,
        bindingGeneration = binding.bindingGeneration,
        events = events,
      )
      writeAtomic(target, json.encodeToString(NanoflowWidgetReplayEvidenceShareDocument.serializer(), document))
      NanoflowWidgetTelemetry.info(
        "widget_replay_evidence_share_prepared",
        mapOf(
          "eventCount" to events.size,
          "ownerDeviceId" to binding.deviceId,
          "bindingGeneration" to binding.bindingGeneration,
        ),
      )
      NanoflowWidgetReplayEvidenceShareFile(
        file = target,
        ownerDeviceId = binding.deviceId,
        bindingGeneration = binding.bindingGeneration,
      )
    }
  }

  /** Deletes only UUID-named files in the exact evidence directory that exceed the TTL. */
  internal fun cleanupStaleFiles(directory: File, nowMs: Long = System.currentTimeMillis()) {
    val files = runCatching { directory.listFiles() }.getOrNull() ?: return
    for (file in files) {
      if (!file.isFile) continue
      // AtomicFile keeps a sibling .bak only after a failed write; expire it with its target.
      val name = file.name.removeSuffix(".bak")
      if (!name.endsWith(".json")) continue
      if (!uuidPattern.matches(name.removeSuffix(".json"))) continue
      if (nowMs - file.lastModified() <= TTL_MS) continue
      runCatching { file.delete() }
    }
  }

  internal fun discard(file: File) {
    runCatching { file.delete() }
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