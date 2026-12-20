package app.nanoflow.host

import android.content.Context
import androidx.test.core.app.ApplicationProvider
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
class NanoflowWidgetReplayEvidenceVisibilityIndexTest {
  private val context: Context = ApplicationProvider.getApplicationContext()

  private fun binding(owner: String, generation: Int = 2): StoredWidgetBinding =
    StoredWidgetBinding("token", owner, generation, "2030-01-01T00:00:00Z")

  @Test
  fun `attempt cache is bounded to 64 keys with least-recently-used eviction`() {
    NanoflowWidgetReplayEvidenceVisibilityIndex.clearForTest(context)
    try {
      val max = NanoflowWidgetReplayEvidenceVisibilityIndex.MAX_ATTEMPT_CACHE_KEYS
      assertEquals(64, max)
      repeat(max) { index ->
        NanoflowWidgetReplayEvidenceVisibilityIndex.recordAttemptForTest("owner-$index", index.toLong())
      }
      assertEquals(max, NanoflowWidgetReplayEvidenceVisibilityIndex.attemptCacheSizeForTest())

      NanoflowWidgetReplayEvidenceVisibilityIndex.recordAttemptForTest("owner-0", 1_000L)
      NanoflowWidgetReplayEvidenceVisibilityIndex.recordAttemptForTest("owner-extra", 1_001L)

      assertEquals(max, NanoflowWidgetReplayEvidenceVisibilityIndex.attemptCacheSizeForTest())
      assertNotNull(NanoflowWidgetReplayEvidenceVisibilityIndex.lastAttemptAtForTest("owner-0"))
      assertNull(NanoflowWidgetReplayEvidenceVisibilityIndex.lastAttemptAtForTest("owner-1"))
      assertNotNull(NanoflowWidgetReplayEvidenceVisibilityIndex.lastAttemptAtForTest("owner-extra"))
    } finally {
      NanoflowWidgetReplayEvidenceVisibilityIndex.clearForTest(context)
    }
  }

  @Test
  fun `visibility remains scoped to current owner and generation without KeyStore`() {
    NanoflowWidgetReplayEvidenceVisibilityIndex.clearForTest(context)
    val ownerA = binding("owner-a")
    val ownerB = binding("owner-b")
    try {
      NanoflowWidgetReplayEvidenceVisibilityIndex.set(context, ownerA, true)
      assertTrue(NanoflowWidgetReplayEvidenceVisibilityIndex.read(context, ownerA))
      assertFalse(NanoflowWidgetReplayEvidenceVisibilityIndex.read(context, ownerB))

      NanoflowWidgetReplayEvidenceVisibilityIndex.set(context, ownerB, true)
      assertTrue(NanoflowWidgetReplayEvidenceVisibilityIndex.read(context, ownerB))
      assertTrue(NanoflowWidgetReplayEvidenceVisibilityIndex.read(context, ownerA))
      assertFalse(NanoflowWidgetReplayEvidenceVisibilityIndex.read(context, ownerA.copy(bindingGeneration = 3)))
      assertFalse(NanoflowWidgetReplayEvidenceVisibilityIndex.read(context, null))
    } finally {
      NanoflowWidgetReplayEvidenceVisibilityIndex.clearForTest(context)
    }
  }
}