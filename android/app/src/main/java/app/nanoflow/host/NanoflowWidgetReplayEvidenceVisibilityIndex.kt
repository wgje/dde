package app.nanoflow.host

import android.content.Context
import java.io.File
import java.util.LinkedHashMap
import java.util.concurrent.ConcurrentHashMap
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock

/**
 * Cheap visibility cache for the widget diagnostic action.
 *
 * Rendering only reads this sidecar. Archive summary checks run off the render path, and a
 * changed sidecar re-enqueues the normal widget refresh so the next render observes it without
 * any request-time archive traversal.
 */
internal object NanoflowWidgetReplayEvidenceVisibilityIndex {
  private const val PREFS = "nanoflow_widget_evidence_visibility"
  private const val MIN_REFRESH_INTERVAL_MS = 30_000L
  internal const val MAX_ATTEMPT_CACHE_KEYS = 64
  private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
  private val refreshMutex = Mutex()
  private val attemptLock = Any()
  private val lastAttemptAtMs = LinkedHashMap<String, Long>()
  private val trailingScheduled = ConcurrentHashMap.newKeySet<String>()

  fun read(context: Context, binding: StoredWidgetBinding?): Boolean {
    if (binding == null) return false
    return context.applicationContext
      .getSharedPreferences(PREFS, Context.MODE_PRIVATE)
      .getBoolean(key(binding), false)
  }

  internal fun set(context: Context, binding: StoredWidgetBinding?, value: Boolean) {
    if (binding == null) return
    context.applicationContext
      .getSharedPreferences(PREFS, Context.MODE_PRIVATE)
      .edit()
      .putBoolean(key(binding), value)
      .apply()
  }

  suspend fun refresh(context: Context, binding: StoredWidgetBinding?): Boolean = refreshMutex.withLock {
    if (binding == null) return@withLock false
    val appContext = context.applicationContext
    var hasEvidence = false
    try {
      val store = NanoflowWidgetReplayStore(appContext)
      store.ensureLegacyArchiveReady()
      val archive = NanoflowWidgetReplayArchiveStore(appContext)
      var archiveSummary = archive.readSummary()
      val archiveRoot = File(appContext.noBackupFilesDir, "widget-replay-archive/v1")
      val quarantineHasData = File(archiveRoot, "quarantine").listFiles()?.any { it.isFile } == true
      val archiveHasData = File(archiveRoot, "index.json").isFile ||
        archiveRoot.listFiles()?.any { it.isFile && it.name.startsWith("segment-") } == true ||
        quarantineHasData
      if (archiveHasData && (archiveSummary.state == "stale" || archiveSummary.state == "missing")) {
        archiveSummary = try {
          archive.rebuildSummary()
        } catch (error: CancellationException) {
          throw error
        } catch (_: Throwable) {
          archiveSummary
        }
      }
      hasEvidence = store.readLive().any { matches(it, binding) } ||
        archiveSummary.hasEvidenceFor(binding.deviceId, binding.bindingGeneration) ||
        archiveSummary.corruptSegments.isNotEmpty() ||
        quarantineHasData ||
        (archiveSummary.state != "current" && (archiveSummary.state != "missing" || archiveHasData))
    } catch (error: CancellationException) {
      throw error
    } catch (_: NanoflowWidgetReplayArchiveCorruptException) {
      // Corrupt or unavailable archive state is conservative: keep the export entry visible.
      hasEvidence = true
    } catch (_: Throwable) {
      hasEvidence = true
    }
    val changed = read(appContext, binding) != hasEvidence
    if (changed) set(appContext, binding, hasEvidence)
    changed
  }

  fun refreshAsync(
    context: Context,
    binding: StoredWidgetBinding?,
    onChanged: (Boolean) -> Unit = {},
  ) {
    if (binding == null) return
    val appContext = context.applicationContext
    scope.launch { performRefresh(appContext, binding, onChanged, force = false) }
  }

  fun refreshCurrentAsync(context: Context, onChanged: (Boolean) -> Unit = {}) {
    val appContext = context.applicationContext
    scope.launch {
      val binding = try {
        NanoflowWidgetStore(appContext).readBinding()
      } catch (error: CancellationException) {
        throw error
      } catch (_: Throwable) {
        null
      } ?: return@launch
      performRefresh(appContext, binding, onChanged, force = false)
    }
  }

  private suspend fun performRefresh(
    context: Context,
    binding: StoredWidgetBinding,
    onChanged: (Boolean) -> Unit,
    force: Boolean,
  ) {
    val key = key(binding)
    val now = System.currentTimeMillis()
    val previous = lastAttemptAt(key)
    val cached = read(context, binding)
    if (!force && cached && previous != null && now - previous < MIN_REFRESH_INTERVAL_MS) {
      if (trailingScheduled.add(key)) {
        scope.launch {
          delay(MIN_REFRESH_INTERVAL_MS - (now - previous))
          trailingScheduled.remove(key)
          performRefresh(context, binding, onChanged, force = true)
        }
      }
      return
    }
    lastAttemptAt(key, now)
    val changed = try {
      refresh(context, binding)
    } catch (error: CancellationException) {
      throw error
    } catch (_: Throwable) {
      false
    }
    if (changed) onChanged(changed)
  }

  internal fun clearForTest(context: Context) {
    context.applicationContext.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
      .edit().clear().commit()
    synchronized(attemptLock) { lastAttemptAtMs.clear() }
    trailingScheduled.clear()
  }

  private fun lastAttemptAt(key: String): Long? = synchronized(attemptLock) {
    val value = lastAttemptAtMs.remove(key)
    if (value != null) lastAttemptAtMs[key] = value
    value
  }

  private fun lastAttemptAt(key: String, atMs: Long) {
    synchronized(attemptLock) {
      lastAttemptAtMs.remove(key)
      lastAttemptAtMs[key] = atMs
      while (lastAttemptAtMs.size > MAX_ATTEMPT_CACHE_KEYS) {
        val eldest = lastAttemptAtMs.keys.firstOrNull() ?: break
        lastAttemptAtMs.remove(eldest)
      }
    }
  }

  internal fun attemptCacheSizeForTest(): Int =
    synchronized(attemptLock) { lastAttemptAtMs.size }

  internal fun recordAttemptForTest(key: String, atMs: Long) {
    lastAttemptAt(key, atMs)
  }

  internal fun lastAttemptAtForTest(key: String): Long? = lastAttemptAt(key)

  private fun matches(event: NanoflowWidgetReplayEvent, binding: StoredWidgetBinding): Boolean =
    event.ownerDeviceId == binding.deviceId &&
      event.bindingGeneration == binding.bindingGeneration &&
      NanoflowWidgetReplayEvidenceShareExporter.isShareRelevant(event.status)

  private fun key(binding: StoredWidgetBinding): String = "${binding.deviceId}|${binding.bindingGeneration}"
}