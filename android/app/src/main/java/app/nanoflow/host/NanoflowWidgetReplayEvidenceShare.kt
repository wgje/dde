package app.nanoflow.host

import android.content.Context
import android.util.AtomicFile
import android.util.JsonWriter
import java.io.File
import java.io.FileOutputStream
import java.io.OutputStreamWriter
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

/**
 * User-facing share document for permanent needs-review / retired-owner evidence.
 *
 * It carries operation identities and owner fences only. Widget tokens, device secrets and
 * push credentials never enter this document, and the file is never uploaded by the app.
 */
@Serializable
internal data class NanoflowWidgetReplayEvidenceShareDocument(
  val schemaVersion: Int = 3,
  val restorable: Boolean = false,
  val partial: Boolean = false,
  val omittedArchiveSegments: Int = 0,
  val archiveGeneration: String = "",
  val archiveState: String = "unavailable",
  val corruptSegments: List<NanoflowWidgetReplayEvidenceShareCorruptSegment> = emptyList(),
  val generatedAtMs: Long,
  val ownerDeviceId: String,
  val bindingGeneration: Int,
  val events: List<NanoflowWidgetReplayEvidenceShareEvent>,
)

@Serializable
internal data class NanoflowWidgetReplayEvidenceShareCorruptSegment(
  val reason: String,
  val byteLength: Long,
  val sha256Hex: String? = null,
)

@Serializable
internal data class NanoflowWidgetReplayEvidenceShareEvent(
  val eventId: String,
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
  val partial: Boolean = false,
  val omittedArchiveSegments: Int = 0,
)

internal class NanoflowWidgetReplayEvidenceShareCorruptException(
  message: String,
  cause: Throwable? = null,
) : IllegalStateException(message, cause)

internal object NanoflowWidgetReplayEvidenceShareExporter {
  internal const val DIRECTORY_NAME = "widget_evidence"
  internal const val TTL_MS: Long = 24L * 60L * 60L * 1000L
  internal const val ARCHIVE_PAGE_SIZE = 100
  private val uuidPattern = Regex(
    "^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$",
  )
  private val exportMutex = Mutex()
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
      val archiveRoot = File(appContext.noBackupFilesDir, "widget-replay-archive/v1")
      val quarantineHasData = File(archiveRoot, "quarantine").listFiles()?.any { it.isFile } == true
      val archiveHasData = File(archiveRoot, "index.json").isFile ||
        archiveRoot.listFiles()?.any { it.isFile && it.name.startsWith("segment-") } == true ||
        quarantineHasData
      val corruptSegments = LinkedHashMap<String, NanoflowWidgetReplayArchiveCorruptSegment>()
      var archiveSummary: NanoflowWidgetReplayArchiveSummary? = null
      var eventCount = 0

      val directory = File(appContext.cacheDir, DIRECTORY_NAME)
      if (!directory.exists() && !directory.mkdirs()) return@withContext null
      cleanupStaleFiles(directory, nowMs)

      val target = File(directory, "${UUID.randomUUID()}.json")
      val atomicFile = AtomicFile(target)
      var stream: FileOutputStream? = null
      try {
        stream = atomicFile.startWrite()
        val writer = JsonWriter(OutputStreamWriter(stream, Charsets.UTF_8))
        writer.beginObject()
        writer.name("events").beginArray()
        fun registerCorrupt(segments: Iterable<NanoflowWidgetReplayArchiveCorruptSegment>) {
          segments.forEach { segment ->
            val key = "${segment.reason}|${sanitizeSha256(segment.sha256Hex).orEmpty()}|${segment.byteLength}|${sanitizeSegmentName(segment.name)}"
            corruptSegments.putIfAbsent(key, segment)
          }
        }
        fun writeEvent(event: NanoflowWidgetReplayEvent, source: String) {
          if (event.ownerDeviceId != binding.deviceId) return
          if (event.bindingGeneration != binding.bindingGeneration) return
          if (!isShareRelevant(event.status)) return
          writer.beginObject()
          writer.name("eventId").value(event.eventId)
          writer.name("operationId").value(event.operationId)
          writer.name("source").value(source)
          writer.name("status").value(event.status)
          writer.name("kind").value(event.kind)
          writer.name("appWidgetId").value(event.appWidgetId.toLong())
          if (event.appWidgetInstanceId == null) writer.name("appWidgetInstanceId").nullValue()
          else writer.name("appWidgetInstanceId").value(event.appWidgetInstanceId)
          val errorCode = sanitizeLastErrorCode(event.lastError)
          if (errorCode == null) writer.name("lastErrorCode").nullValue()
          else writer.name("lastErrorCode").value(errorCode)
          writer.name("createdAtMs").value(event.createdAtMs)
          writer.name("updatedAtMs").value(event.updatedAtMs)
          writer.endObject()
          eventCount += 1
        }

        try {
          archiveSummary = store.readEvidencePagesSnapshot(
            ownerDeviceId = binding.deviceId,
            bindingGeneration = binding.bindingGeneration,
            pageSize = ARCHIVE_PAGE_SIZE,
            consumeLive = { writeEvent(it, "live") },
          ) { page ->
            registerCorrupt(page.corruptSegments)
            page.events.forEach { writeEvent(it, "archive") }
            true
          }
          archiveSummary.corruptSegments.forEach { registerCorrupt(listOf(it)) }
        } catch (_: NanoflowWidgetReplayArchiveCorruptException) {
          registerCorrupt(
            listOf(
              NanoflowWidgetReplayArchiveCorruptSegment(
                name = "archive",
                quarantinedRelativePath = null,
                reason = "archive-read-failed",
                byteLength = 0,
                sha256Hex = null,
              ),
            ),
          )
        }

        if (corruptSegments.isEmpty() && archiveHasData && archiveSummary?.state?.let { it != "current" } == true) {
          registerCorrupt(
            listOf(
              NanoflowWidgetReplayArchiveCorruptSegment(
                name = "archive-index",
                quarantinedRelativePath = null,
                reason = "archive-${sanitizeReason(archiveSummary?.state)}",
                byteLength = 0,
                sha256Hex = null,
              ),
            ),
          )
        }
        if (corruptSegments.isEmpty() && quarantineHasData) {
          registerCorrupt(
            listOf(
              NanoflowWidgetReplayArchiveCorruptSegment(
                name = "legacy-quarantine",
                quarantinedRelativePath = null,
                reason = "legacy-quarantine",
                byteLength = 0,
                sha256Hex = null,
              ),
            ),
          )
        }
        val partial = corruptSegments.isNotEmpty() || quarantineHasData ||
          (archiveHasData && archiveSummary?.state?.let { it != "current" } == true)
        writer.endArray()
        writer.name("schemaVersion").value(3)
        writer.name("restorable").value(false)
        writer.name("partial").value(partial)
        writer.name("omittedArchiveSegments").value(corruptSegments.size)
        writer.name("archiveGeneration").value(archiveSummary?.generation.orEmpty())
        writer.name("archiveState").value(archiveSummary?.state ?: "unavailable")
        writer.name("corruptSegments").beginArray()
        corruptSegments.values.forEach { segment ->
          writer.beginObject()
          writer.name("segmentName").value(sanitizeSegmentName(segment.name))
          val relativePath = sanitizeRelativePath(segment.quarantinedRelativePath)
          if (relativePath == null) writer.name("relativePath").nullValue()
          else writer.name("relativePath").value(relativePath)
          writer.name("reason").value(sanitizeReason(segment.reason))
          writer.name("byteLength").value(segment.byteLength)
          val sha256 = sanitizeSha256(segment.sha256Hex)
          if (sha256 == null) writer.name("sha256Hex").nullValue()
          else writer.name("sha256Hex").value(sha256)
          writer.endObject()
        }
        writer.endArray()
        writer.name("generatedAtMs").value(nowMs)
        writer.name("ownerDeviceId").value(binding.deviceId)
        writer.name("bindingGeneration").value(binding.bindingGeneration)
        writer.endObject()
        writer.flush()
        atomicFile.finishWrite(stream)
        stream = null
      } catch (error: Throwable) {
        stream?.let { runCatching { atomicFile.failWrite(it) } }
        runCatching { target.delete() }
        throw error
      }

      if (eventCount == 0 && corruptSegments.isEmpty()) {
        discard(target)
        NanoflowWidgetReplayEvidenceVisibilityIndex.set(appContext, binding, false)
        return@withContext null
      }
      NanoflowWidgetReplayEvidenceVisibilityIndex.set(appContext, binding, true)
      val partial = corruptSegments.isNotEmpty() || quarantineHasData ||
        (archiveHasData && archiveSummary?.state?.let { it != "current" } == true)
      NanoflowWidgetTelemetry.info(
        "widget_replay_evidence_share_prepared",
        mapOf(
          "eventCount" to eventCount,
          "ownerDeviceId" to binding.deviceId,
          "bindingGeneration" to binding.bindingGeneration,
          "partial" to partial,
          "omittedArchiveSegments" to corruptSegments.size,
        ),
      )
      NanoflowWidgetReplayEvidenceShareFile(
        file = target,
        ownerDeviceId = binding.deviceId,
        bindingGeneration = binding.bindingGeneration,
        partial = partial,
        omittedArchiveSegments = corruptSegments.size,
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

  internal fun sanitizeSegmentName(raw: String?): String {
    val basename = raw.orEmpty().substringAfterLast('/').substringAfterLast('\\')
    if (basename.isBlank() || basename == "." || basename == "..") return "redacted"
    val safe = basename.replace(Regex("[^A-Za-z0-9._-]"), "-").trim('-').take(128)
    return safe.ifBlank { "redacted" }
  }

  internal fun sanitizeRelativePath(raw: String?): String? {
    val normalized = raw.orEmpty().trim().replace('\\', '/')
    if (normalized.isBlank() || normalized.startsWith("/")) return null
    if (normalized.contains('\u0000') || Regex("^[A-Za-z]:").containsMatchIn(normalized)) return null
    val parts = normalized.split('/').filter { it.isNotEmpty() }
    if (parts.isEmpty() || parts.any { it == "." || it == ".." }) return null
    val safe = parts.joinToString("/")
    return safe.takeIf { it.length <= 240 }
  }

  internal fun sanitizeReason(raw: String?): String {
    val safe = raw.orEmpty().lowercase()
      .replace(Regex("[^a-z0-9-]+"), "-")
      .trim('-')
      .take(80)
    return safe.ifBlank { "corrupt" }
  }

  internal fun sanitizeSha256(raw: String?): String? {
    val value = raw.orEmpty().trim().lowercase()
    return value.takeIf { sha256Pattern.matches(it) }
  }

  private val sha256Pattern = Regex("^[0-9a-f]{64}$")
}