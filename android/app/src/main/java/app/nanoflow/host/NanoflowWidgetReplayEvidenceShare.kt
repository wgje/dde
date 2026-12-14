package app.nanoflow.host

import android.content.Context
import android.util.AtomicFile
import java.io.File
import java.io.FileOutputStream
import java.util.UUID
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch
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
  val lastErrorCode: String? = null,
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
  internal const val ARCHIVE_PAGE_SIZE = 100
  internal const val MAX_EXPORT_EVENTS = 5_000
  private val uuidPattern = Regex(
    "^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$",
  )
  private val exportMutex = Mutex()
  private val json = Json {
    encodeDefaults = true
    prettyPrint = false
  }
  private val maintenanceScope = CoroutineScope(SupervisorJob() + Dispatchers.IO)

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
      val store = NanoflowWidgetReplayStore(appContext)
      val seenOperationIds = HashSet<String>()
      val candidates = ArrayList<NanoflowWidgetReplayEvent>()
      fun collect(events: Iterable<NanoflowWidgetReplayEvent>) {
        for (event in events) {
          if (event.ownerDeviceId != binding.deviceId) continue
          if (event.bindingGeneration != binding.bindingGeneration) continue
          if (!isShareRelevant(event.status)) continue
          if (!seenOperationIds.add(event.operationId)) continue
          candidates += event
        }
      }

      collect(store.readLive())
      var cursor: String? = null
      do {
        val page = store.readArchivePage(
          ownerDeviceId = binding.deviceId,
          bindingGeneration = binding.bindingGeneration,
          cursor = cursor,
          limit = ARCHIVE_PAGE_SIZE,
        )
        collect(page.events)
        if (candidates.size > MAX_EXPORT_EVENTS) {
          throw IllegalStateException("Widget replay evidence export exceeds bounded event limit")
        }
        val nextCursor = page.nextCursor
        if (nextCursor != null && nextCursor == cursor) {
          throw IllegalStateException("Widget replay archive returned a non-advancing cursor")
        }
        cursor = nextCursor
      } while (cursor != null)

      val events = candidates
        .sortedWith(compareBy({ it.createdAtMs }, { it.operationId }))
        .map {
          NanoflowWidgetReplayEvidenceShareEvent(
            operationId = it.operationId,
            status = it.status,
            kind = it.kind,
            appWidgetId = it.appWidgetId,
            appWidgetInstanceId = it.appWidgetInstanceId,
            lastErrorCode = sanitizeLastErrorCode(it.lastError),
            createdAtMs = it.createdAtMs,
            updatedAtMs = it.updatedAtMs,
          )
        }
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
      // AtomicFile keeps .bak/.new siblings after a failed/interrupted write; expire them together.
      val name = file.name.removeSuffix(".bak").removeSuffix(".new")
      if (!name.endsWith(".json")) continue
      if (!uuidPattern.matches(name.removeSuffix(".json"))) continue
      if (nowMs - file.lastModified() <= TTL_MS) continue
      runCatching { file.delete() }
    }
  }

  internal fun discard(file: File) {
    for (suffix in listOf("", ".bak", ".new")) {
      runCatching { File(file.path + suffix).delete() }
    }
  }

  /** Proactive TTL cleanup for app start / widget refresh; never blocks the caller thread. */
  suspend fun cleanupStale(context: Context) {
    withContext(Dispatchers.IO) {
      val directory = File(context.applicationContext.cacheDir, DIRECTORY_NAME)
      if (directory.isDirectory) cleanupStaleFiles(directory)
    }
  }

  /** App-start cleanup. File maintenance must not delay the launch trampoline. */
  internal fun cleanupStaleAsync(context: Context) {
    val appContext = context.applicationContext
    maintenanceScope.launch { cleanupStale(appContext) }
  }

  /**
   * Stable allowlist code for diagnostics. Raw server/exception text never leaves the device.
   */
  internal fun sanitizeLastErrorCode(raw: String?): String? {
    val value = raw?.trim().orEmpty()
    if (value.isEmpty()) return null
    if (value == "owner or binding generation changed before replay") return NANOFLOW_WIDGET_REPLAY_RETIRED_OWNER
    if (value == "needs-review") return "needs-review"
    val http = httpStatusPattern.matchEntire(value)?.groupValues?.getOrNull(1)
    return if (http != null) "http-$http" else "unclassified"
  }

  private val httpStatusPattern = Regex("^(?:http[-_ ]?)?([1-5][0-9]{2})$", RegexOption.IGNORE_CASE)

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