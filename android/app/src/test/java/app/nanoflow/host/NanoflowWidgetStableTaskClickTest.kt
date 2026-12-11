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
import kotlin.test.assertNotEquals
import kotlin.test.assertTrue

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class NanoflowWidgetStableTaskClickTest {
  private val context: Context
    get() = RuntimeEnvironment.getApplication()

  @Test
  fun `stable task id resolves after reorder instead of stale position`() {
    val repository = NanoflowWidgetRepository(context)
    val reordered = summaryOf(
      TaskSeed("task-b", "project-b", 1),
      TaskSeed("task-a", "project-a", 2),
    )

    assertEquals(
      "./#/projects/project-b/task/task-b?entry=widget&intent=open-workspace",
      repository.resolveSelectedTaskEntryUrl(reordered, "task-b", 0),
    )
    assertEquals(
      "./#/projects/project-a/task/task-a?entry=widget&intent=open-workspace",
      repository.resolveSelectedTaskEntryUrl(reordered, "task-a", 0),
    )
    assertEquals(
      "./#/projects?entry=widget&intent=open-workspace",
      repository.resolveSelectedTaskEntryUrl(reordered, "deleted-task", 0),
    )
  }

  @Test
  fun `invalid stable task id fails closed to workspace`() {
    val repository = NanoflowWidgetRepository(context)
    val summary = summaryOf(TaskSeed("task-a", "project-a", 1, valid = false))

    assertEquals(
      "./#/projects?entry=widget&intent=open-workspace",
      repository.resolveSelectedTaskEntryUrl(summary, "task-a", 0),
    )
    assertEquals(
      "./#/projects?entry=widget&intent=open-workspace",
      repository.resolveSelectedTaskEntryUrl(null, "task-a", 0),
    )
  }

  @Test
  fun `stable ids follow task identity across reorder`() {
    val taskA = nanoflowWidgetStableItemId("task-a", "TAB", "TAB:0")
    val taskB = nanoflowWidgetStableItemId("task-b", "TAB", "TAB:1")

    assertNotEquals(taskA, taskB)
    assertEquals(taskA, nanoflowWidgetStableItemId("task-a", "TAB", "TAB:1"))
    assertEquals(taskB, nanoflowWidgetStableItemId("task-b", "TAB", "TAB:0"))
    assertNotEquals(
      nanoflowWidgetStableItemId("task-a", "COMPLETE:0", "FOCUS:0"),
      nanoflowWidgetStableItemId("task-a", "WAIT:0", "FOCUS:1"),
    )
  }

  @Test
  fun `click and fallback plumbing carries stable task id`() {
    val actionFactory = source("NanoflowWidgetActionFactory.kt")
    assertTrue(actionFactory.contains("taskId = task?.taskId?.takeIf { it.isNotBlank() }"))
    assertTrue(actionFactory.contains("NanoflowWidgetReceiver.EXTRA_TASK_ID"))

    val receiver = source("NanoflowWidgetReceiver.kt")
    assertTrue(receiver.contains("taskId = intent.getStringExtra(EXTRA_TASK_ID)"))

    val launcher = source("NanoflowTwaLauncherActivity.kt")
    assertTrue(launcher.contains("NanoflowWidgetReceiver.EXTRA_TASK_ID"))
    assertTrue(launcher.contains("requestedTaskId = request.taskId"))

    val coordinator = source("NanoflowWidgetFocusMutationCoordinator.kt")
    assertTrue(coordinator.contains("OpenApp(taskId, targetIndex)"))
    assertTrue(coordinator.contains("taskId = delivery.taskId"))
  }

  private fun summaryOf(vararg tasks: TaskSeed): WidgetSummaryResponse {
    val first = tasks.first()
    return WidgetSummaryResponse(
      cloudUpdatedAt = "2026-12-11T00:00:00Z",
      freshnessState = "fresh",
      trustState = "trusted",
      sourceState = "cloud-confirmed",
      focus = WidgetFocusSummary(
        active = true,
        taskId = first.taskId,
        projectId = first.projectId,
        title = first.taskId,
        valid = first.valid,
      ),
      commandCenter = WidgetCommandCenterSummary(
        slots = tasks.map { task ->
          WidgetCommandCenterSlot(
            position = task.position,
            taskId = task.taskId,
            projectId = task.projectId,
            title = task.taskId,
            isMain = task.position == 1,
            isFocused = task.position == 1,
            valid = task.valid,
          )
        },
        mainTaskId = first.taskId,
        focusedTaskId = first.taskId,
      ),
    )
  }

  private data class TaskSeed(
    val taskId: String,
    val projectId: String,
    val position: Int,
    val valid: Boolean = true,
  )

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
