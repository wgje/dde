package app.nanoflow.host

import android.appwidget.AppWidgetManager
import android.content.ComponentName
import android.content.Context
import androidx.test.core.app.ApplicationProvider
import androidx.work.Configuration
import androidx.work.WorkManager
import androidx.work.testing.SynchronousExecutor
import androidx.work.testing.WorkManagerTestInitHelper
import java.util.concurrent.Executor
import java.util.concurrent.TimeUnit
import org.junit.After
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows
import org.robolectric.annotation.Config
import kotlin.test.assertEquals
import kotlin.test.assertTrue

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class NanoflowFirebaseDeletedMessagesTest {
  private val context: Context = ApplicationProvider.getApplicationContext()

  @After
  fun closeWorkManager() {
    WorkManagerTestInitHelper.closeWorkDatabase()
  }

  @Test
  fun `firebase deleted messages requests whole widget reconciliation only when installed`() {
    val configuration = Configuration.Builder()
      .setExecutor(Executor { _ -> /* Leave the worker queued for inspection. */ })
      .setTaskExecutor(SynchronousExecutor())
      .build()
    WorkManagerTestInitHelper.initializeTestWorkManager(context, configuration)
    val workManager = WorkManager.getInstance(context)
    fun refreshes() = workManager.getWorkInfosForUniqueWork(NanoflowWidgetPushSignalWorker.signalName(null))
      .get(5, TimeUnit.SECONDS)
    val before = NanoflowWidgetTwaSessionRefresh.currentDirtyEpoch(context)
    val controller = Robolectric.buildService(NanoflowFirebaseMessagingService::class.java).create()
    try {
      val service = controller.get()
      service.onDeletedMessages()
      assertTrue(refreshes().isEmpty())
      assertEquals(before, NanoflowWidgetTwaSessionRefresh.currentDirtyEpoch(context))

      val manager = AppWidgetManager.getInstance(context)
      Shadows.shadowOf(manager).bindAppWidgetId(
        42, ComponentName(context, NanoflowWidgetReceiver::class.java),
      )
      service.onDeletedMessages()

      assertEquals(1, refreshes().size)
      assertEquals(before + 1, NanoflowWidgetTwaSessionRefresh.currentDirtyEpoch(context))
    } finally {
      controller.destroy()
    }
  }
}
