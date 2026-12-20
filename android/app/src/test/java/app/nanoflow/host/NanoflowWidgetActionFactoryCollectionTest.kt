package app.nanoflow.host

import android.content.Context
import java.nio.file.Files
import java.nio.file.Path
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class NanoflowWidgetActionFactoryCollectionTest {
  private val context: Context
    get() = RuntimeEnvironment.getApplication()

  @Test
  fun `onCreate leaves the collection dataset unloaded`() {
    val factory = NanoflowWidgetActionFactory(context, appWidgetId = 1)

    factory.onCreate()

    assertEquals(0, factory.getCount())
  }

  @Test
  fun `collection callbacks load the dataset in onDataSetChanged`() {
    val source = source("NanoflowWidgetActionFactory.kt")
    val onCreateBody = source.substringAfter("override fun onCreate()")
      .substringBefore("override fun onDataSetChanged()")
    val onDataSetChangedBody = source.substringAfter("override fun onDataSetChanged()")
      .substringBefore("override fun onDestroy()")

    assertTrue(!onCreateBody.contains("refreshItems()"))
    assertTrue(onDataSetChangedBody.contains("refreshItems()"))
  }

  private fun source(fileName: String): String {
    val candidates = listOf(
      Path.of("src/main/java/app/nanoflow/host/$fileName"),
      Path.of("app/src/main/java/app/nanoflow/host/$fileName"),
      Path.of("android/app/src/main/java/app/nanoflow/host/$fileName"),
    )
    return candidates.firstOrNull(Files::exists)
      ?.toFile()
      ?.readText()
      ?: error("$fileName was not found from ${Path.of("").toAbsolutePath()}")
  }
}