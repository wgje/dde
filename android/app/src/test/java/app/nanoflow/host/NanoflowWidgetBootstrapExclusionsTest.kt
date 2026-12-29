package app.nanoflow.host

import android.content.Context
import android.content.SharedPreferences
import androidx.test.core.app.ApplicationProvider
import java.util.UUID
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import kotlin.test.assertEquals
import kotlin.test.assertIs
import kotlin.test.assertTrue

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class NanoflowWidgetBootstrapExclusionsTest {
  private val context: Context = ApplicationProvider.getApplicationContext()
  private val preferences by lazy {
    context.getSharedPreferences("nanoflow-widget-bootstrap-exclusions", Context.MODE_PRIVATE)
  }
  private var now = 1_000L

  private fun store() = NanoflowWidgetBootstrapExclusions(preferences) { now }

  @Before
  fun reset() {
    preferences.edit().clear().commit()
    now = 1_000L
  }

  @Test
  fun `overlapping callbacks accumulate one cumulative exclusion set`() {
    val store = store()
    now = 1_000L
    assertTrue(store.record(330, UUID.randomUUID()))
    now = 1_500L
    assertTrue(store.record(331, UUID.randomUUID()))

    val snapshot = store.snapshot()

    assertEquals(setOf(330, 331), snapshot.entries.map { it.appWidgetId }.toSet())
    assertEquals(2, snapshot.version)
  }

  @Test
  fun `one live claim owns the batch and a simultaneous claim is held`() {
    val store = store()
    store.record(330, UUID.randomUUID())
    val ownerA = UUID.randomUUID()
    val ownerB = UUID.randomUUID()

    val claimedA = assertIs<NanoflowWidgetBootstrapClaimResult.Claimed>(store.claim(ownerA))
    assertIs<NanoflowWidgetBootstrapClaimResult.HeldByAnother>(store.claim(ownerB))

    store.release(claimedA.claim)

    val reclaimed = store.claim(ownerB)
    assertIs<NanoflowWidgetBootstrapClaimResult.Claimed>(reclaimed)
    assertEquals(ownerB, reclaimed.claim.ownerToken)
  }

  @Test
  fun `settle removes only the observed batch and clears the claim`() {
    val store = store()
    store.record(330, UUID.randomUUID())
    store.record(331, UUID.randomUUID())
    val owner = UUID.randomUUID()
    val claimed = assertIs<NanoflowWidgetBootstrapClaimResult.Claimed>(store.claim(owner))

    store.settle(claimed.claim)

    val snapshot = store.snapshot()
    assertTrue(snapshot.entries.isEmpty())
    assertEquals(false, snapshot.fallbackPending)
    assertIs<NanoflowWidgetBootstrapClaimResult.NothingPending>(store.claim(UUID.randomUUID()))
  }

  @Test
  fun `a stale claim cannot clear newer evidence`() {
    val store = store()
    store.record(330, UUID.randomUUID())
    val owner = UUID.randomUUID()
    val stale = assertIs<NanoflowWidgetBootstrapClaimResult.Claimed>(store.claim(owner))

    now += 500
    store.record(330, UUID.randomUUID())
    store.record(331, UUID.randomUUID())
    store.settle(stale.claim)

    val snapshot = store.snapshot()
    assertEquals(setOf(330, 331), snapshot.entries.map { it.appWidgetId }.toSet())
    assertEquals(1, snapshot.entries.count { it.appWidgetId == 330 })
    val next = assertIs<NanoflowWidgetBootstrapClaimResult.Claimed>(store().claim(UUID.randomUUID()))
    assertEquals(snapshot.entries, next.claim.snapshot.entries)
  }

  @Test
  fun `fallback generations settle only for the observed generation`() {
    val store = store()
    assertTrue(store.requestFallback())
    val owner = UUID.randomUUID()
    val claim = assertIs<NanoflowWidgetBootstrapClaimResult.Claimed>(store.claim(owner))
    assertTrue(claim.claim.snapshot.fallbackPending)

    assertTrue(store.requestFallback())
    store.settle(claim.claim)
    assertTrue(store.snapshot().fallbackPending, "a newer fallback generation must survive")

    val next = assertIs<NanoflowWidgetBootstrapClaimResult.Claimed>(store().claim(UUID.randomUUID()))
    store.settle(next.claim)
    assertEquals(false, store.snapshot().fallbackPending)
  }

  @Test
  fun `an expired claim can be taken over`() {
    val store = store()
    store.record(330, UUID.randomUUID())
    assertIs<NanoflowWidgetBootstrapClaimResult.Claimed>(store.claim(UUID.randomUUID()))

    now += NanoflowWidgetBootstrapExclusions.CLAIM_TTL_MS + 1

    assertIs<NanoflowWidgetBootstrapClaimResult.Claimed>(store.claim(UUID.randomUUID()))
  }

  @Test
  fun `an expired or foreign owner cannot settle the current holder batch`() {
    val store = store()
    store.record(330, UUID.randomUUID())
    val first = assertIs<NanoflowWidgetBootstrapClaimResult.Claimed>(store.claim(UUID.randomUUID()))

    now += NanoflowWidgetBootstrapExclusions.CLAIM_TTL_MS + 1
    val second = assertIs<NanoflowWidgetBootstrapClaimResult.Claimed>(store.claim(UUID.randomUUID()))

    store.settle(first.claim)
    assertTrue(store.snapshot().entries.isNotEmpty(), "a stale owner must not clear the new holder batch")
    assertIs<NanoflowWidgetBootstrapClaimResult.HeldByAnother>(store.claim(UUID.randomUUID()))

    store.settle(second.claim)
    assertTrue(store.snapshot().entries.isEmpty())
  }

  @Test
  fun `a failed claim write does not grant ownership`() {
    val store = store()
    store.record(330, UUID.randomUUID())
    val failing = NanoflowWidgetBootstrapExclusions(FailingCommitPreferences(preferences)) { now }

    assertIs<NanoflowWidgetBootstrapClaimResult.ClaimNotPersisted>(failing.claim(UUID.randomUUID()))

    val claimed = assertIs<NanoflowWidgetBootstrapClaimResult.Claimed>(store.claim(UUID.randomUUID()))
    store.settle(claimed.claim)
  }

  @Test
  fun `expired evidence is pruned before it can suppress a sweep`() {
    val store = store()
    store.record(330, UUID.randomUUID())

    now += NanoflowWidgetBootstrapExclusions.MAX_AGE_MS + 1

    assertTrue(store.snapshot().entries.isEmpty())
    assertIs<NanoflowWidgetBootstrapClaimResult.NothingPending>(store.claim(UUID.randomUUID()))
  }

  @Test
  fun `evidence count stays bounded and keeps the newest entries`() {
    val store = store()
    repeat(40) { index ->
      now += 1
      store.record(400 + index, UUID.randomUUID())
    }

    val entries = store.snapshot().entries

    assertEquals(NanoflowWidgetBootstrapExclusions.MAX_ENTRIES, entries.size)
    assertEquals((408..439).toSet(), entries.map { it.appWidgetId }.toSet())
  }

  @Test
  fun `unknown or corrupt state fails closed and recovers on the next record`() {
    preferences.edit().putString("state", "v3|not-a-number|0|0||0|garbage").commit()

    val store = store()
    assertTrue(store.snapshot().entries.isEmpty())

    store.record(330, UUID.randomUUID())

    assertEquals(listOf(330), store.snapshot().entries.map { it.appWidgetId })
  }

  @Test
  fun `removing one exact work leaves other evidence untouched`() {
    val store = store()
    val first = UUID.randomUUID()
    val second = UUID.randomUUID()
    store.record(330, first)
    store.record(331, second)

    store.removeWork(330, first)

    assertEquals(listOf(331), store.snapshot().entries.map { it.appWidgetId })
  }

  private class FailingCommitPreferences(private val delegate: SharedPreferences) : SharedPreferences {
    override fun getAll(): MutableMap<String, *> = delegate.all
    override fun getString(key: String?, defValue: String?): String? = delegate.getString(key, defValue)
    override fun getStringSet(key: String?, defValues: MutableSet<String>?): MutableSet<String>? =
      delegate.getStringSet(key, defValues)
    override fun getInt(key: String?, defValue: Int): Int = delegate.getInt(key, defValue)
    override fun getLong(key: String?, defValue: Long): Long = delegate.getLong(key, defValue)
    override fun getFloat(key: String?, defValue: Float): Float = delegate.getFloat(key, defValue)
    override fun getBoolean(key: String?, defValue: Boolean): Boolean = delegate.getBoolean(key, defValue)
    override fun contains(key: String?): Boolean = delegate.contains(key)
    override fun edit(): SharedPreferences.Editor = FailingEditor(delegate.edit())
    override fun registerOnSharedPreferenceChangeListener(
      listener: SharedPreferences.OnSharedPreferenceChangeListener?,
    ) = delegate.registerOnSharedPreferenceChangeListener(listener)
    override fun unregisterOnSharedPreferenceChangeListener(
      listener: SharedPreferences.OnSharedPreferenceChangeListener?,
    ) = delegate.unregisterOnSharedPreferenceChangeListener(listener)

    private class FailingEditor(private val delegate: SharedPreferences.Editor) : SharedPreferences.Editor {
      override fun putString(key: String?, value: String?) = apply { delegate.putString(key, value) }
      override fun putStringSet(key: String?, values: MutableSet<String>?) = apply { delegate.putStringSet(key, values) }
      override fun putInt(key: String?, value: Int) = apply { delegate.putInt(key, value) }
      override fun putLong(key: String?, value: Long) = apply { delegate.putLong(key, value) }
      override fun putFloat(key: String?, value: Float) = apply { delegate.putFloat(key, value) }
      override fun putBoolean(key: String?, value: Boolean) = apply { delegate.putBoolean(key, value) }
      override fun remove(key: String?) = apply { delegate.remove(key) }
      override fun clear() = apply { delegate.clear() }
      override fun commit(): Boolean = false
      override fun apply() = Unit
    }
  }
}