package app.nanoflow.host

import android.content.Context
import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.security.MessageDigest
import java.util.UUID
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.serialization.Serializable
import kotlinx.serialization.builtins.ListSerializer
import kotlinx.serialization.json.Json

@Serializable
internal data class NanoflowWidgetReplayArchiveSegment(
  val name: String,
  val eventCount: Int,
  val eventIds: List<String>,
  val byteLength: Long,
  val sha256: String,
)

@Serializable
internal data class NanoflowWidgetReplayArchiveIndex(
  val schemaVersion: Int = 1,
  val segments: List<NanoflowWidgetReplayArchiveSegment>,
)

internal data class NanoflowWidgetReplayArchivePage(
  val events: List<NanoflowWidgetReplayEvent>,
  val nextCursor: String?,
)

@Serializable
internal data class NanoflowWidgetReplayArchiveCorruptSegment(
  val name: String,
  val byteLength: Long,
  val sha256Hex: String? = null,
  val reason: String,
  val quarantinedRelativePath: String? = null,
)

internal data class NanoflowWidgetReplayArchiveSnapshotPage(
  val events: List<NanoflowWidgetReplayEvent>,
  val nextCursor: String?,
  val corruptSegments: List<NanoflowWidgetReplayArchiveCorruptSegment>,
  val generation: String,
  val partialReason: String? = null,
)

@Serializable
internal data class NanoflowWidgetReplayArchiveOwnerSummary(
  val needsReview: Int = 0,
  val retiredOwner: Int = 0,
  val lastUpdatedAtMs: Long = 0,
)

@Serializable
internal data class NanoflowWidgetReplayArchiveSummary(
  val schemaVersion: Int = 1,
  val generation: String = "",
  val owners: Map<String, NanoflowWidgetReplayArchiveOwnerSummary> = emptyMap(),
  val corruptSegments: List<NanoflowWidgetReplayArchiveCorruptSegment> = emptyList(),
  val quarantineFingerprint: String = "",
  val state: String = "current",
)

internal fun nanoflowWidgetEvidenceOwnerKey(
  ownerDeviceId: String,
  bindingGeneration: Int,
): String = "$ownerDeviceId|$bindingGeneration"

internal fun NanoflowWidgetReplayArchiveSummary.hasEvidenceFor(
  ownerDeviceId: String,
  bindingGeneration: Int,
): Boolean = owners[nanoflowWidgetEvidenceOwnerKey(ownerDeviceId, bindingGeneration)]
  ?.let { it.needsReview > 0 || it.retiredOwner > 0 } == true

internal class NanoflowWidgetReplayArchiveCorruptException(
  message: String,
  cause: Throwable? = null,
) : IllegalStateException(message, cause)

/**
 * Durable, append-only, segmented evidence archive. The DataStore journal stays
 * the hot replay path; this store owns only permanent needs-review/retired-owner
 * history.
 *
 * Segment files are immutable. A new segment is fsynced before the derivable
 * index advances, so a crash between the two leaves an orphan segment that the
 * next directory reconciliation discovers. Corrupt segments are moved under
 * `quarantine/` with their original bytes intact. Reads fail closed after
 * quarantine instead of silently returning a smaller archive; the next call can
 * rebuild the index from the remaining immutable segments.
 */
internal class NanoflowWidgetReplayArchiveStore(
  private val context: Context,
) {
  // Archive writers are created per NanoflowWidgetReplayStore instance. The
  // process-wide lock is required because Android components share one process
  // and two store instances must not interleave segment/index publication.
  private val mutex: Mutex get() = PROCESS_MUTEX
  private val json = Json { encodeDefaults = true; ignoreUnknownKeys = true }
  private val eventsSerializer = ListSerializer(NanoflowWidgetReplayEvent.serializer())
  private val root = File(context.noBackupFilesDir, "$DIRECTORY_NAME/v1")
  private val quarantineRoot = File(root, QUARANTINE_DIRECTORY_NAME)
  private val indexFile = File(root, INDEX_FILE_NAME)
  private val summaryFile = File(root, SUMMARY_FILE_NAME)
  private val summaryStaleFile = File(root, SUMMARY_STALE_FILE_NAME)
  private val generationFile = File(root, GENERATION_FILE_NAME)
  private val quarantineFingerprintFile = File(root, QUARANTINE_FINGERPRINT_FILE_NAME)
  private val segmentPattern = Regex("^segment-([0-9]{8})\\.json$")
  private val quarantineSegmentPattern = Regex("^segment-(segment-([0-9]{8})\\.json)-[0-9]+-[0-9a-fA-F]{8}\\.corrupt$")
  private val quarantineIndexPattern = Regex("^index-(index\\.json)-[0-9]+-[0-9a-fA-F]{8}\\.corrupt$")
  private val quarantineLegacyPattern = Regex("^legacy-archive-[0-9]+-[0-9a-fA-F]{8}\\.corrupt\\.json$")
  private val quarantineTempPattern = Regex("^temp-(segment-([0-9]{8})\\.json|index\\.json)\\.tmp-[0-9a-fA-F]{8}-[0-9]+-[0-9a-fA-F]{8}\\.corrupt$")

  /** Test seam: proves a snapshot pass loads the index once, not once per page. */
  internal var indexLoadObserverForTest: (() -> Unit)? = null
  internal var quarantineRenameForTest: ((File, File) -> Boolean)? = null
  internal var quarantineCopyForTest: ((File, File) -> Unit)? = null

  suspend fun appendAll(events: List<NanoflowWidgetReplayEvent>): Int = mutex.withLock {
    withContext(Dispatchers.IO) { appendLocked(events) }
  }

  suspend fun readAll(): List<NanoflowWidgetReplayEvent> = mutex.withLock {
    withContext(Dispatchers.IO) { readAllLocked() }
  }

  suspend fun readPage(
    ownerDeviceId: String?,
    bindingGeneration: Int?,
    cursor: String?,
    limit: Int,
  ): NanoflowWidgetReplayArchivePage = mutex.withLock {
    withContext(Dispatchers.IO) {
      readPageLocked(ownerDeviceId, bindingGeneration, cursor, limit)
    }
  }

  /**
   * Single-pass, non-strict snapshot traversal. Corrupt segments are quarantined
   * and reported, but healthy segments still stream through [consume].
   *
   * Cursor format: `segment-00000042.json:37` (0-based event offset). If a cursor
   * segment disappeared, traversal continues from the next segment and the page
   * carries `partialReason="cursor-segment-missing"`.
   *
   * Must not call back into this store from [consume]: the process-wide archive
   * mutex is held for the entire traversal.
   */
  suspend fun readPagesSnapshot(
    ownerDeviceId: String?,
    bindingGeneration: Int?,
    pageSize: Int,
    fromCursor: String? = null,
    consume: suspend (NanoflowWidgetReplayArchiveSnapshotPage) -> Boolean,
  ): NanoflowWidgetReplayArchiveSummary = mutex.withLock {
    withContext(Dispatchers.IO) {
      readPagesSnapshotLocked(ownerDeviceId, bindingGeneration, pageSize, fromCursor, consume)
    }
  }

  /** O(owner/generation + one fingerprint file); never lists quarantine files, scans segments or reads evidence bytes. */
  suspend fun readSummary(): NanoflowWidgetReplayArchiveSummary = mutex.withLock {
    withContext(Dispatchers.IO) { readSummaryLocked() }
  }

  /** Maintenance-only full rebuild; writes the sidecar and clears its stale marker. */
  suspend fun rebuildSummary(): NanoflowWidgetReplayArchiveSummary = mutex.withLock {
    withContext(Dispatchers.IO) { rebuildSummaryLocked() }
  }

  /** Preserve unreadable legacy archive bytes before the caller removes the source key. */
  suspend fun quarantineLegacy(raw: String, label: String): File = mutex.withLock {
    withContext(Dispatchers.IO) { writeQuarantineLocked(label, raw.toByteArray(Charsets.UTF_8)) }
  }

  internal fun clearForTest() {
    runBlocking {
      PROCESS_MUTEX.withLock { root.deleteRecursively() }
    }
  }

  private fun appendLocked(events: List<NanoflowWidgetReplayEvent>): Int {
    val unique = dedupeByEventId(events)
    if (unique.isEmpty()) return 0
    root.mkdirs()
    recoverTempFilesLocked()
    val index = loadIndexLocked()
    val segments = index.segments.toMutableList()
    val known = segments.flatMapTo(HashSet()) { it.eventIds }
    var remaining = unique.filter { it.eventId !in known }
    if (remaining.isEmpty()) return 0

    val previousGeneration = generationOf(index)
    val previousSummary = readSummaryFileLocked()
    val quarantineFingerprint = computeQuarantineFingerprintLocked()
    val incrementalSummary = !summaryStaleFile.isFile &&
      previousSummary != null &&
      previousSummary.generation == previousGeneration &&
      previousSummary.quarantineFingerprint == quarantineFingerprint
    // The marker is written before any segment/index change. A crash from here on
    // leaves the sidecar explicitly stale instead of silently missing new evidence.
    runCatching { writeAtomicBytes(summaryStaleFile, byteArrayOf(1)) }

    var nextSegment = segments.mapNotNull { segmentNumber(it.name) }.maxOrNull()?.plus(1) ?: 1
    val written = ArrayList<NanoflowWidgetReplayEvent>()
    while (remaining.isNotEmpty()) {
      val chunk = remaining.take(SEGMENT_EVENT_LIMIT)
      val name = "segment-%08d.json".format(nextSegment)
      writeSegmentLocked(name, chunk)
      segments += segmentFor(name, chunk)
      nextSegment += 1
      written += chunk
      remaining = remaining.drop(chunk.size)
    }
    val newIndex = NanoflowWidgetReplayArchiveIndex(segments = segments)
    writeIndexLocked(newIndex)

    if (incrementalSummary) {
      val base = requireNotNull(previousSummary)
      val owners = base.owners.toMutableMap()
      written.forEach { accumulateOwner(owners, it) }
      tryWriteSummaryLocked(
        base.copy(
          generation = generationOf(newIndex),
          owners = owners,
          quarantineFingerprint = quarantineFingerprint,
          state = if (base.corruptSegments.isEmpty()) "current" else "corrupt",
        ),
      )
    } else {
      rebuildSummaryLocked()
    }
    return written.size
  }

  private suspend fun readPagesSnapshotLocked(
    ownerDeviceId: String?,
    bindingGeneration: Int?,
    pageSize: Int,
    fromCursor: String?,
    consume: suspend (NanoflowWidgetReplayArchiveSnapshotPage) -> Boolean,
  ): NanoflowWidgetReplayArchiveSummary {
    val index = loadIndexLocked(strictCorruption = false)
    val generation = generationOf(index)
    val pageLimit = pageSize.coerceIn(1, MAX_PAGE_SIZE)
    val owners = HashMap<String, NanoflowWidgetReplayArchiveOwnerSummary>()
    val corruptSegments = LinkedHashMap<String, NanoflowWidgetReplayArchiveCorruptSegment>()
    var partialReason: String? = null
    var pageEvents = ArrayList<NanoflowWidgetReplayEvent>(pageLimit)
    var pageCorrupt = LinkedHashMap<String, NanoflowWidgetReplayArchiveCorruptSegment>()
    quarantineInventoryLocked().forEach {
      mergeCorrupt(corruptSegments, it)
      mergeCorrupt(pageCorrupt, it)
    }
    var stopped = false

    var segmentIndex = 0
    var startOffset = 0
    if (fromCursor != null) {
      val cursor = parseCursor(fromCursor)
      if (cursor == null) {
        partialReason = "cursor-invalid"
      } else {
        val exact = index.segments.indexOfFirst { it.name == cursor.segmentName }
        if (exact >= 0) {
          segmentIndex = exact
          startOffset = cursor.offset
        } else {
          segmentIndex = index.segments.indexOfFirst { it.name > cursor.segmentName }
            .let { if (it < 0) index.segments.size else it }
          partialReason = "cursor-segment-missing"
        }
      }
    }
    val startSegmentIndex = segmentIndex
    val startPartialReason = partialReason

    suspend fun emit(nextCursor: String?): Boolean {
      val page = NanoflowWidgetReplayArchiveSnapshotPage(
        events = pageEvents,
        nextCursor = nextCursor,
        corruptSegments = pageCorrupt.values.toList(),
        generation = generation,
        partialReason = partialReason,
      )
      pageEvents = ArrayList(pageLimit)
      pageCorrupt = LinkedHashMap()
      partialReason = null
      return consume(page)
    }

    while (segmentIndex < index.segments.size && !stopped) {
      val segment = index.segments[segmentIndex]
      val snapshot = readSegmentSnapshotLocked(segment)
      snapshot.corrupt?.let {
        mergeCorrupt(corruptSegments, it)
        mergeCorrupt(pageCorrupt, it)
      }
      val events = snapshot.events
      val begin = if (segmentIndex == startSegmentIndex) {
        startOffset.coerceIn(0, events.size)
      } else {
        0
      }
      var eventIndex = begin
      while (eventIndex < events.size) {
        val event = events[eventIndex]
        accumulateOwner(owners, event)
        if ((ownerDeviceId != null && event.ownerDeviceId != ownerDeviceId) ||
          (bindingGeneration != null && event.bindingGeneration != bindingGeneration)
        ) {
          eventIndex += 1
          continue
        }
        if (pageEvents.size == pageLimit) {
          val next = cursorOf(segment.name, eventIndex)
          if (!emit(next)) {
            stopped = true
            break
          }
        }
        pageEvents += event
        eventIndex += 1
      }
      if (stopped) break
      segmentIndex += 1
    }
    if (!stopped && (pageEvents.isNotEmpty() || pageCorrupt.isNotEmpty())) {
      emit(null)
    }

    val state = when {
      corruptSegments.isNotEmpty() -> "corrupt"
      stopped || startPartialReason != null -> "partial"
      else -> "current"
    }
    return NanoflowWidgetReplayArchiveSummary(
      generation = generation,
      owners = owners,
      corruptSegments = corruptSegments.values.toList(),
      quarantineFingerprint = computeQuarantineFingerprintLocked(),
      state = state,
    )
  }

  private fun readSummaryLocked(): NanoflowWidgetReplayArchiveSummary {
    val stale = summaryStaleFile.isFile
    val currentFingerprint = readQuarantineFingerprintLocked()
    val raw = runCatching { summaryFile.takeIf { it.isFile }?.readText() }.getOrNull()
    val decoded = raw?.let {
      runCatching {
        json.decodeFromString(NanoflowWidgetReplayArchiveSummary.serializer(), it)
      }.getOrNull()
    }
    if (decoded == null) {
      return NanoflowWidgetReplayArchiveSummary(
        quarantineFingerprint = currentFingerprint,
        state = when {
          stale -> "stale"
          raw != null -> "corrupt"
          currentFingerprint.isNotEmpty() -> "stale"
          else -> "missing"
        },
      )
    }
    val currentGeneration = runCatching {
      generationFile.takeIf { it.isFile }?.readText()?.trim()
    }.getOrNull()
    return decoded.copy(
      quarantineFingerprint = currentFingerprint,
      state = when {
        stale -> "stale"
        currentGeneration == null -> "stale"
        currentGeneration != decoded.generation -> "stale"
        decoded.quarantineFingerprint != currentFingerprint -> "stale"
        decoded.state == "current" || decoded.state == "corrupt" -> decoded.state
        else -> "corrupt"
      },
    )
  }

  private fun readSummaryFileLocked(): NanoflowWidgetReplayArchiveSummary? {
    val raw = runCatching { summaryFile.takeIf { it.isFile }?.readText() }.getOrNull() ?: return null
    return runCatching {
      json.decodeFromString(NanoflowWidgetReplayArchiveSummary.serializer(), raw)
    }.getOrNull()
  }

  private data class QuarantinedEvidenceFile(
    val file: File,
    val name: String,
    val kind: String,
  )

  private fun quarantinedEvidenceFilesLocked(): List<QuarantinedEvidenceFile> {
    val canonicalRoot = runCatching { quarantineRoot.canonicalFile }.getOrNull() ?: return emptyList()
    return quarantineRoot.listFiles()
      ?.asSequence()
      ?.filter { it.isFile }
      ?.mapNotNull { file ->
        val segmentMatch = quarantineSegmentPattern.matchEntire(file.name)
        val indexMatch = quarantineIndexPattern.matchEntire(file.name)
        val legacyMatch = quarantineLegacyPattern.matchEntire(file.name)
        val tempMatch = quarantineTempPattern.matchEntire(file.name)
        val entry = when {
          segmentMatch != null -> {
            val originalName = segmentMatch.groupValues[1]
            if (!segmentPattern.matches(originalName)) return@mapNotNull null
            QuarantinedEvidenceFile(file, originalName, "segment")
          }
          indexMatch != null -> QuarantinedEvidenceFile(file, "index.json", "index")
          legacyMatch != null -> QuarantinedEvidenceFile(file, "legacy-archive", "legacy")
          tempMatch != null -> {
            val baseName = tempMatch.groupValues[1]
            val kind = if (baseName.startsWith("segment-")) "temp-segment" else "temp-index"
            QuarantinedEvidenceFile(file, "temp:$baseName", kind)
          }
          else -> return@mapNotNull null
        }
        val canonical = runCatching { file.canonicalFile }.getOrNull() ?: return@mapNotNull null
        if (!canonical.toPath().startsWith(canonicalRoot.toPath())) return@mapNotNull null
        entry
      }
      ?.sortedBy { it.file.name }
      ?.toList()
      .orEmpty()
  }

  /** O(quarantine files) stats only; never reads evidence bytes. */
  private fun computeQuarantineFingerprintLocked(): String {
    val files = quarantinedEvidenceFilesLocked()
    if (files.isEmpty()) return ""
    val material = files.joinToString("|") {
      "${it.file.name}:${runCatching { it.file.length() }.getOrDefault(0L)}:${runCatching { it.file.lastModified() }.getOrDefault(0L)}"
    }
    return sha256(material.toByteArray(Charsets.UTF_8))
  }

  /**
   * O(1) for readSummary: reads only the cached fingerprint file. If it is
   * missing, a present quarantine directory is reported as unknown/stale
   * without listing or hashing its contents.
   */
  private fun readQuarantineFingerprintLocked(): String {
    val cached = runCatching {
      quarantineFingerprintFile.takeIf { it.isFile }?.readText()?.trim()
    }.getOrNull()
    if (cached != null) return cached
    return if (quarantineRoot.isDirectory) "present-unknown" else ""
  }

  /** Streaming SHA-256/length; safe for large quarantined evidence. */
  private fun quarantineDigestLocked(file: File): Pair<Long, String?> = runCatching {
    val digest = MessageDigest.getInstance("SHA-256")
    var length = 0L
    file.inputStream().use { input ->
      val buffer = ByteArray(64 * 1024)
      while (true) {
        val read = input.read(buffer)
        if (read < 0) break
        if (read == 0) continue
        digest.update(buffer, 0, read)
        length += read
      }
    }
    length to digest.digest().joinToString("") { "%02x".format(it) }
  }.getOrElse {
    runCatching { file.length() }.getOrDefault(0L) to null
  }

  private fun quarantineInventoryLocked(): List<NanoflowWidgetReplayArchiveCorruptSegment> {
    val merged = LinkedHashMap<String, NanoflowWidgetReplayArchiveCorruptSegment>()
    for (item in quarantinedEvidenceFilesLocked()) {
      val (byteLength, sha256Hex) = quarantineDigestLocked(item.file)
      mergeCorrupt(
        merged,
        NanoflowWidgetReplayArchiveCorruptSegment(
          name = item.name,
          byteLength = byteLength,
          sha256Hex = sha256Hex,
          reason = if (sha256Hex == null) {
            "quarantined-${item.kind}-unreadable"
          } else {
            "quarantined-${item.kind}"
          },
          quarantinedRelativePath = runCatching { item.file.relativeTo(root).invariantSeparatorsPath }.getOrNull(),
        ),
      )
    }
    return merged.values.toList()
  }

  private fun invalidateQuarantineFingerprintLocked() {
    runCatching { quarantineFingerprintFile.delete() }
    runCatching { writeAtomicBytes(summaryStaleFile, byteArrayOf(1)) }
  }

  private fun mergeCorrupt(
    target: MutableMap<String, NanoflowWidgetReplayArchiveCorruptSegment>,
    entry: NanoflowWidgetReplayArchiveCorruptSegment,
  ) {
    val key = "${entry.name}|${entry.sha256Hex.orEmpty()}|${entry.byteLength}"
    val previous = target[key]
    if (previous == null ||
      (previous.reason.startsWith("quarantined") && !entry.reason.startsWith("quarantined"))
    ) {
      target[key] = entry
    }
  }

  private fun rebuildSummaryLocked(): NanoflowWidgetReplayArchiveSummary {
    val index = loadIndexLocked(strictCorruption = false)
    val owners = HashMap<String, NanoflowWidgetReplayArchiveOwnerSummary>()
    val corruptSegments = LinkedHashMap<String, NanoflowWidgetReplayArchiveCorruptSegment>()
    quarantineInventoryLocked().forEach { mergeCorrupt(corruptSegments, it) }
    for (segment in index.segments) {
      val snapshot = readSegmentSnapshotLocked(segment)
      snapshot.corrupt?.let { mergeCorrupt(corruptSegments, it) }
      snapshot.events.forEach { accumulateOwner(owners, it) }
    }
    val entries = corruptSegments.values.toList()
    val summary = NanoflowWidgetReplayArchiveSummary(
      generation = generationOf(index),
      owners = owners,
      corruptSegments = entries,
      quarantineFingerprint = computeQuarantineFingerprintLocked(),
      state = if (entries.isEmpty()) "current" else "corrupt",
    )
    tryWriteSummaryLocked(summary)
    return summary
  }

  private fun tryWriteSummaryLocked(summary: NanoflowWidgetReplayArchiveSummary) {
    runCatching {
      writeAtomicBytes(generationFile, summary.generation.toByteArray(Charsets.UTF_8))
      writeAtomicBytes(quarantineFingerprintFile, summary.quarantineFingerprint.toByteArray(Charsets.UTF_8))
      writeAtomicBytes(
        summaryFile,
        json.encodeToString(NanoflowWidgetReplayArchiveSummary.serializer(), summary)
          .toByteArray(Charsets.UTF_8),
      )
      runCatching { summaryStaleFile.delete() }
    }.onFailure { error ->
      runCatching { writeAtomicBytes(summaryStaleFile, byteArrayOf(1)) }
      NanoflowWidgetTelemetry.warn(
        "widget_replay_archive_summary_write_failed",
        mapOf("state" to summary.state),
        error,
      )
    }
  }

  private fun accumulateOwner(
    owners: MutableMap<String, NanoflowWidgetReplayArchiveOwnerSummary>,
    event: NanoflowWidgetReplayEvent,
  ) {
    if (event.status != "needs-review" && event.status != NANOFLOW_WIDGET_REPLAY_RETIRED_OWNER) return
    val key = nanoflowWidgetEvidenceOwnerKey(event.ownerDeviceId, event.bindingGeneration)
    val previous = owners[key] ?: NanoflowWidgetReplayArchiveOwnerSummary()
    owners[key] = previous.copy(
      needsReview = previous.needsReview + if (event.status == "needs-review") 1 else 0,
      retiredOwner = previous.retiredOwner + if (event.status == NANOFLOW_WIDGET_REPLAY_RETIRED_OWNER) 1 else 0,
      lastUpdatedAtMs = maxOf(previous.lastUpdatedAtMs, event.updatedAtMs),
    )
  }

  private data class SnapshotSegment(
    val events: List<NanoflowWidgetReplayEvent>,
    val corrupt: NanoflowWidgetReplayArchiveCorruptSegment?,
  )

  private fun readSegmentSnapshotLocked(segment: NanoflowWidgetReplayArchiveSegment): SnapshotSegment {
    val file = File(root, segment.name)
    val bytes = runCatching { file.readBytes() }.getOrElse { error ->
      val quarantined = quarantineFileLocked(file, "segment")
      NanoflowWidgetTelemetry.warn(
        "widget_replay_archive_segment_quarantined",
        mapOf("segment" to segment.name, "reason" to "read-failed"),
        error,
      )
      return SnapshotSegment(
        emptyList(),
        corruptEntry(
          segment.name,
          runCatching { file.length() }.getOrDefault(0L),
          null,
          "read-failed",
          quarantined,
        ),
      )
    }
    if (!segmentMetadataMatches(segment, bytes)) {
      val quarantined = quarantineFileLocked(file, "segment")
      return SnapshotSegment(
        emptyList(),
        corruptEntry(
          segment.name,
          bytes.size.toLong(),
          sha256(bytes),
          "metadata-mismatch",
          quarantined,
        ),
      )
    }
    val events = runCatching {
      json.decodeFromString(eventsSerializer, String(bytes, Charsets.UTF_8))
    }.getOrElse { error ->
      val quarantined = quarantineFileLocked(file, "segment")
      NanoflowWidgetTelemetry.warn(
        "widget_replay_archive_segment_quarantined",
        mapOf("segment" to segment.name, "bytes" to bytes.size, "reason" to "decode-failed"),
        error,
      )
      return SnapshotSegment(
        emptyList(),
        corruptEntry(
          segment.name,
          bytes.size.toLong(),
          sha256(bytes),
          "decode-failed",
          quarantined,
        ),
      )
    }
    return SnapshotSegment(events, null)
  }

  private fun readSegmentFileSnapshotLocked(name: String): SnapshotSegment {
    val file = File(root, name)
    val bytes = runCatching { file.readBytes() }.getOrElse { error ->
      val quarantined = quarantineFileLocked(file, "segment")
      NanoflowWidgetTelemetry.warn(
        "widget_replay_archive_segment_quarantined",
        mapOf("segment" to name, "reason" to "read-failed"),
        error,
      )
      return SnapshotSegment(
        emptyList(),
        corruptEntry(
          name,
          runCatching { file.length() }.getOrDefault(0L),
          null,
          "read-failed",
          quarantined,
        ),
      )
    }
    val events = runCatching {
      json.decodeFromString(eventsSerializer, String(bytes, Charsets.UTF_8))
    }.getOrElse { error ->
      val quarantined = quarantineFileLocked(file, "segment")
      NanoflowWidgetTelemetry.warn(
        "widget_replay_archive_segment_quarantined",
        mapOf("segment" to name, "bytes" to bytes.size, "reason" to "decode-failed"),
        error,
      )
      return SnapshotSegment(
        emptyList(),
        corruptEntry(
          name,
          bytes.size.toLong(),
          sha256(bytes),
          "decode-failed",
          quarantined,
        ),
      )
    }
    return SnapshotSegment(events, null)
  }

  private fun corruptEntry(
    name: String,
    byteLength: Long,
    sha256Hex: String?,
    reason: String,
    quarantined: File?,
  ): NanoflowWidgetReplayArchiveCorruptSegment = NanoflowWidgetReplayArchiveCorruptSegment(
    name = name,
    byteLength = byteLength,
    sha256Hex = sha256Hex,
    reason = reason,
    quarantinedRelativePath = quarantined
      ?.let { runCatching { it.relativeTo(root).invariantSeparatorsPath }.getOrNull() },
  )

  private data class ParsedCursor(
    val segmentName: String,
    val offset: Int,
  )

  private fun parseCursor(cursor: String?): ParsedCursor? {
    if (cursor.isNullOrBlank()) return null
    val separator = cursor.lastIndexOf(':')
    if (separator <= 0) return null
    val name = cursor.substring(0, separator)
    val offset = cursor.substring(separator + 1).toIntOrNull() ?: return null
    if (!segmentPattern.matches(name) || offset < 0) return null
    return ParsedCursor(name, offset)
  }

  private fun cursorOf(segmentName: String, offset: Int): String = "$segmentName:$offset"

  private fun generationOf(index: NanoflowWidgetReplayArchiveIndex): String =
    sha256(
      index.segments.joinToString("|") { "${it.name}:${it.byteLength}:${it.sha256}" }
        .toByteArray(Charsets.UTF_8),
    )
  private fun readAllLocked(): List<NanoflowWidgetReplayEvent> {
    val index = loadIndexLocked()
    val result = ArrayList<NanoflowWidgetReplayEvent>()
    for (segment in index.segments) {
      val bytes = readSegmentBytesLocked(segment.name)
      val events = decodeSegmentLocked(segment.name, bytes)
      if (!segmentMetadataMatches(segment, bytes)) {
        quarantineFileLocked(File(root, segment.name), "segment")
        throw NanoflowWidgetReplayArchiveCorruptException(
          "Widget replay archive metadata mismatch for ${segment.name}; bytes quarantined",
        )
      }
      result += events
    }
    return dedupeByEventId(result)
  }

  private fun readPageLocked(
    ownerDeviceId: String?,
    bindingGeneration: Int?,
    cursor: String?,
    limit: Int,
  ): NanoflowWidgetReplayArchivePage {
    val pageSize = limit.coerceIn(1, MAX_PAGE_SIZE)
    val index = loadIndexLocked()
    val start = if (cursor == null) {
      0
    } else {
      index.segments.indexOfFirst { cursor in it.eventIds }.takeIf { it >= 0 }
        ?: throw IllegalArgumentException("Widget replay archive cursor is not present")
    }

    val result = ArrayList<NanoflowWidgetReplayEvent>(pageSize)
    var cursorSeen = cursor == null
    var lastReturned: String? = null
    var hasMore = false
    var segmentPosition = start
    while (segmentPosition < index.segments.size) {
      val segment = index.segments[segmentPosition]
      val bytes = readSegmentBytesLocked(segment.name)
      if (!segmentMetadataMatches(segment, bytes)) {
        quarantineFileLocked(File(root, segment.name), "segment")
        throw NanoflowWidgetReplayArchiveCorruptException(
          "Widget replay archive metadata mismatch for ${segment.name}; bytes quarantined",
        )
      }
      val events = decodeSegmentLocked(segment.name, bytes)
      for (event in events) {
        if (!cursorSeen) {
          if (event.eventId == cursor) cursorSeen = true
          continue
        }
        if (ownerDeviceId != null && event.ownerDeviceId != ownerDeviceId) continue
        if (bindingGeneration != null && event.bindingGeneration != bindingGeneration) continue
        if (result.size == pageSize) {
          hasMore = true
          break
        }
        result += event
        lastReturned = event.eventId
      }
      if (hasMore) break
      segmentPosition += 1
    }
    return NanoflowWidgetReplayArchivePage(result, if (hasMore) lastReturned else null)
  }

  private fun loadIndexLocked(strictCorruption: Boolean = true): NanoflowWidgetReplayArchiveIndex {
    indexLoadObserverForTest?.invoke()
    recoverTempFilesLocked()
    val directoryNames = segmentFileNamesLocked()
    val raw = runCatching { indexFile.takeIf { it.isFile }?.readText() }.getOrNull()
    val decoded = raw?.let {
      runCatching {
        json.decodeFromString(NanoflowWidgetReplayArchiveIndex.serializer(), it)
      }.getOrNull()
    }
    if (decoded != null && indexMatchesDirectoryLocked(decoded, directoryNames)) {
      return decoded
    }
    if (raw != null && decoded == null) {
      // Preserve bytes from an unreadable index; segments remain the source of truth.
      runCatching { quarantineFileLocked(indexFile, "index") }
    }
    val rebuilt = rebuildIndexLocked(strictCorruption)
    writeIndexLocked(rebuilt)
    return rebuilt
  }

  private fun indexMatchesDirectoryLocked(
    index: NanoflowWidgetReplayArchiveIndex,
    directoryNames: Set<String>,
  ): Boolean {
    if (index.segments.map { it.name }.distinct().size != index.segments.size) return false
    if (index.segments.any { !segmentPattern.matches(it.name) }) return false
    if (index.segments.mapTo(HashSet()) { it.name } != directoryNames) return false
    return index.segments.all { File(root, it.name).isFile }
  }

  private fun rebuildIndexLocked(strictCorruption: Boolean): NanoflowWidgetReplayArchiveIndex {
    root.mkdirs()
    recoverTempFilesLocked()
    val files = segmentFileNamesLocked()
      .sorted()
      .map { File(root, it) }
    val segments = ArrayList<NanoflowWidgetReplayArchiveSegment>(files.size)
    for (file in files) {
      if (strictCorruption) {
        val bytes = readSegmentBytesLocked(file.name)
        val events = decodeSegmentLocked(file.name, bytes)
        segments += segmentFor(file.name, events)
        continue
      }
      val snapshot = readSegmentFileSnapshotLocked(file.name)
      if (snapshot.corrupt == null) {
        segments += segmentFor(file.name, snapshot.events)
      } else if (file.isFile) {
        // Quarantine itself can fail. Keep a metadata-only entry so directory
        // reconciliation does not loop, while snapshot traversal can retry and
        // report the corrupt source instead of silently dropping it.
        val bytes = runCatching { file.readBytes() }.getOrElse { ByteArray(0) }
        segments += NanoflowWidgetReplayArchiveSegment(
          name = file.name,
          eventCount = 0,
          eventIds = emptyList(),
          byteLength = bytes.size.toLong(),
          sha256 = sha256(bytes),
        )
      }
    }
    return NanoflowWidgetReplayArchiveIndex(segments = segments)
  }

  private fun segmentFileNamesLocked(): Set<String> =
    root.listFiles()
      ?.filter { it.isFile && segmentPattern.matches(it.name) }
      ?.mapTo(HashSet()) { it.name }
      .orEmpty()

  /**
   * A crash can leave a fully fsynced temp file before publication. Promote it
   * when the target is missing and the bytes decode; otherwise move the temp to
   * quarantine. Never delete the only recoverable bytes.
   */
  private fun recoverTempFilesLocked() {
    root.listFiles()
      ?.filter { it.isFile && it.name.contains(".tmp-") }
      ?.forEach { temp ->
        val baseName = temp.name.substringBefore(".tmp-")
        val target = File(root, baseName)
        val promotable = !target.exists() && when {
          baseName == INDEX_FILE_NAME -> runCatching {
            json.decodeFromString(NanoflowWidgetReplayArchiveIndex.serializer(), temp.readText())
          }.isSuccess
          segmentPattern.matches(baseName) -> runCatching {
            json.decodeFromString(eventsSerializer, temp.readText())
          }.isSuccess
          else -> false
        }
        if (!promotable || !temp.renameTo(target)) {
          quarantineFileLocked(temp, "temp")
        }
      }
  }

  private fun readSegmentBytesLocked(name: String): ByteArray {
    val file = File(root, name)
    return runCatching { file.readBytes() }.getOrElse { error ->
      quarantineFileLocked(file, "segment")
      throw NanoflowWidgetReplayArchiveCorruptException(
        "Widget replay archive segment $name could not be read",
        error,
      )
    }
  }

  private fun decodeSegmentLocked(
    name: String,
    bytes: ByteArray,
  ): List<NanoflowWidgetReplayEvent> = runCatching {
    json.decodeFromString(eventsSerializer, String(bytes, Charsets.UTF_8))
  }.getOrElse { error ->
    quarantineFileLocked(File(root, name), "segment")
    NanoflowWidgetTelemetry.warn(
      "widget_replay_archive_segment_quarantined",
      mapOf("segment" to name, "bytes" to bytes.size),
      error,
    )
    throw NanoflowWidgetReplayArchiveCorruptException(
      "Widget replay archive segment $name is corrupt; original bytes quarantined",
      error,
    )
  }

  private fun segmentFor(
    name: String,
    events: List<NanoflowWidgetReplayEvent>,
  ): NanoflowWidgetReplayArchiveSegment {
    val bytes = json.encodeToString(eventsSerializer, events).toByteArray(Charsets.UTF_8)
    return NanoflowWidgetReplayArchiveSegment(
      name = name,
      eventCount = events.size,
      eventIds = events.map { it.eventId },
      byteLength = bytes.size.toLong(),
      sha256 = sha256(bytes),
    )
  }

  private fun segmentMetadataMatches(
    segment: NanoflowWidgetReplayArchiveSegment,
    bytes: ByteArray,
  ): Boolean = segment.byteLength == bytes.size.toLong() && segment.sha256 == sha256(bytes)

  private fun dedupeByEventId(
    events: List<NanoflowWidgetReplayEvent>,
  ): List<NanoflowWidgetReplayEvent> {
    if (events.size < 2) return events
    val positions = HashMap<String, Int>(events.size)
    val unique = ArrayList<NanoflowWidgetReplayEvent>(events.size)
    for (event in events) {
      val existing = positions[event.eventId]
      if (existing == null) {
        positions[event.eventId] = unique.size
        unique += event
      } else {
        // Later evidence wins so terminal state is never downgraded by an older copy.
        unique[existing] = event
      }
    }
    return unique
  }

  private fun quarantineFileLocked(file: File, label: String): File? {
    if (!file.isFile) return null
    quarantineRoot.mkdirs()
    val target = File(
      quarantineRoot,
      "$label-${file.name}-${System.currentTimeMillis()}-${randomSuffix()}.corrupt",
    )
    val renamed = quarantineRenameForTest?.invoke(file, target) ?: file.renameTo(target)
    if (!renamed) {
      // A rename failure falls back to copy, but a partial target must never
      // justify deleting the only complete source bytes. Verify source stability
      // and the full target digest before removing the source.
      val sourceBefore = quarantineDigestLocked(file)
      val copySucceeded = runCatching {
        val injected = quarantineCopyForTest
        if (injected != null) injected(file, target) else file.copyTo(target, overwrite = false)
      }.isSuccess
      val sourceAfter = quarantineDigestLocked(file)
      val targetDigest = if (copySucceeded) quarantineDigestLocked(target) else null
      val completeCopy = copySucceeded &&
        sourceBefore.second != null &&
        sourceBefore == sourceAfter &&
        targetDigest == sourceBefore
      if (completeCopy) {
        runCatching { file.delete() }
      } else {
        // Drop an incomplete target; the source remains the authoritative bytes.
        runCatching { target.delete() }
      }
    }
    if (label == "segment" || label == "index" || label == "temp") invalidateQuarantineFingerprintLocked()
    return target.takeIf { it.isFile }
  }

  private fun writeQuarantineLocked(label: String, bytes: ByteArray): File {
    quarantineRoot.mkdirs()
    val target = File(
      quarantineRoot,
      "$label-${System.currentTimeMillis()}-${randomSuffix()}.corrupt.json",
    )
    writeAtomicBytes(target, bytes)
    invalidateQuarantineFingerprintLocked()
    return target
  }

  private fun segmentNumber(name: String): Int? =
    segmentPattern.matchEntire(name)?.groupValues?.getOrNull(1)?.toIntOrNull()

  private fun randomSuffix(): String = UUID.randomUUID().toString().take(8)

  private fun sha256(bytes: ByteArray): String =
    MessageDigest.getInstance("SHA-256").digest(bytes).joinToString("") { "%02x".format(it) }

  private fun writeSegmentLocked(name: String, events: List<NanoflowWidgetReplayEvent>) {
    writeAtomicBytes(
      File(root, name),
      json.encodeToString(eventsSerializer, events).toByteArray(Charsets.UTF_8),
    )
  }

  private fun writeIndexLocked(index: NanoflowWidgetReplayArchiveIndex) {
    writeAtomicBytes(
      indexFile,
      json.encodeToString(NanoflowWidgetReplayArchiveIndex.serializer(), index)
        .toByteArray(Charsets.UTF_8),
    )
    // Cheap currency token for readSummary. A crash between index and this file
    // leaves the summary explicitly stale; it never silently claims newer data.
    runCatching {
      writeAtomicBytes(generationFile, generationOf(index).toByteArray(Charsets.UTF_8))
    }
  }

  /**
   * Replace-on-success with read-back verification. A failed write leaves the
   * previous index in place; callers must treat the exception as fatal and keep
   * the hot journal event.
   */
  private fun writeAtomicBytes(target: File, bytes: ByteArray) {
    val parent = target.parentFile ?: throw IOException("Archive target has no parent")
    parent.mkdirs()
    val temp = File(parent, "${target.name}.tmp-${randomSuffix()}")
    var published = false
    try {
      FileOutputStream(temp).use { stream ->
        stream.write(bytes)
        stream.fd.sync()
      }
      if (!temp.renameTo(target)) {
        // Windows cannot rename over an existing file. The index is derivable;
        // deleting it here is safe because immutable segments remain the source
        // of truth. Segment names are only written when they do not yet exist.
        if (target.exists() && !target.delete()) {
          throw IOException("Unable to replace archive file ${target.name}")
        }
        if (!temp.renameTo(target)) {
          throw IOException("Unable to publish archive file ${target.name}")
        }
      }
      val actual = target.readBytes()
      if (!actual.contentEquals(bytes)) {
        throw IOException("Archive file ${target.name} failed read-back verification")
      }
      published = true
    } finally {
      if (published) runCatching { temp.delete() }
    }
  }

  private companion object {
    // Shared by every archive store instance in this Android process.
    val PROCESS_MUTEX = Mutex()
    const val DIRECTORY_NAME = "widget-replay-archive"
    const val INDEX_FILE_NAME = "index.json"
    const val SUMMARY_FILE_NAME = "summary.json"
    const val SUMMARY_STALE_FILE_NAME = "summary.stale"
    const val GENERATION_FILE_NAME = "generation.txt"
    const val QUARANTINE_FINGERPRINT_FILE_NAME = "quarantine.fingerprint"
    const val QUARANTINE_DIRECTORY_NAME = "quarantine"
    const val SEGMENT_EVENT_LIMIT = 256
    const val MAX_PAGE_SIZE = 200
  }
}