package app.nanoflow.host

import android.app.AlertDialog
import android.appwidget.AppWidgetManager
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Bundle
import android.os.SystemClock
import android.widget.Toast
import androidx.core.splashscreen.SplashScreen.Companion.installSplashScreen
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleOwner
import androidx.lifecycle.LifecycleRegistry
import androidx.lifecycle.lifecycleScope
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import com.google.androidbrowserhelper.trusted.LauncherActivity
import com.google.androidbrowserhelper.trusted.SharedPreferencesTokenStore
import com.google.androidbrowserhelper.trusted.TwaLauncher
import com.google.androidbrowserhelper.trusted.TwaProviderPicker

/**
 * Activity extras are not an authenticated command channel. Gate mutations must
 * use the widget receiver's owner/generation-fenced durable replay path.
 */
internal data class SafeActivityLaunchSelection(
  val launchIntent: NanoFlowLaunchIntent,
)

internal fun selectSafeActivityLaunch(
  requestedIntent: NanoFlowLaunchIntent,
): SafeActivityLaunchSelection {
  val launchIntent = when (requestedIntent) {
    NanoFlowLaunchIntent.MARK_GATE_READ,
    NanoFlowLaunchIntent.MARK_GATE_COMPLETE,
    -> NanoFlowLaunchIntent.OPEN_FOCUS_TOOLS
    else -> requestedIntent
  }
  return SafeActivityLaunchSelection(launchIntent)
}

internal const val BOOTSTRAP_TWA_SESSION_ID: Int = 0x4E460002

internal enum class TwaLaunchSessionPolicy(val telemetryValue: String) {
  DEFAULT_WORKSPACE("default-workspace"),
  ISOLATED_BOOTSTRAP("isolated-bootstrap"),
}

internal data class TwaLaunchPolicy(
  val sessionPolicy: TwaLaunchSessionPolicy,
  val sessionId: Int?,
)

internal fun resolveTwaLaunchPolicy(launchUri: Uri): TwaLaunchPolicy =
  if (NanoflowBootstrapContract.isBootstrapLaunchUri(launchUri)) {
    TwaLaunchPolicy(
      sessionPolicy = TwaLaunchSessionPolicy.ISOLATED_BOOTSTRAP,
      sessionId = BOOTSTRAP_TWA_SESSION_ID,
    )
  } else {
    TwaLaunchPolicy(
      sessionPolicy = TwaLaunchSessionPolicy.DEFAULT_WORKSPACE,
      sessionId = null,
    )
  }

internal fun verifiedOwnerContextContinuationNonce(
  ownerState: NanoflowWidgetOwnerIdentityState?,
  pendingBootstrap: PendingBootstrapState?,
  expectedNonce: String? = null,
  nowMs: Long = System.currentTimeMillis(),
): String? {
  val pending = ownerState?.pending ?: return null
  if (pending.stage != NanoflowWidgetOwnerStage.REGISTER_PENDING) return null
  if (pending.ownerUserId == null || pending.instanceId == null) return null
  val stored = pendingBootstrap ?: return null
  if (stored.nonce != pending.nonce || stored.issuedAtMs != pending.issuedAtMs) return null
  if (nowMs < pending.issuedAtMs || nowMs >= pending.expiresAtMs) return null
  if (expectedNonce != null && expectedNonce != pending.nonce) return null
  return pending.nonce
}

/** Reads the existing owner-attempt/nonce prefs; never creates a second continuation truth. */
internal suspend fun resolveOwnerContextContinuationNonce(
  context: Context,
  appWidgetId: Int,
  expectedNonce: String? = null,
  nowMs: Long = System.currentTimeMillis(),
): String? {
  if (!NanoflowWidgetReceiver.hasInstalledWidgets(context, appWidgetId)) return null
  val store = NanoflowWidgetStore(context)
  val pendingBootstrap = store.readPendingBootstrap(appWidgetId) ?: return null
  val identity = store.ensureDeviceIdentity()
  val snapshot = context.widgetDataStore.data.first()
  if (snapshot[ownerRecoveryStatusKey(appWidgetId)] == OWNER_RECOVERY_STATUS_REQUIRED) return null
  val rawOwnerState = snapshot[ownerIdentityKey(appWidgetId)] ?: return null
  val scope = NanoflowWidgetOwnerScope(
    installationId = identity.installationId,
    deviceId = identity.deviceId,
    hostInstanceId = appWidgetId.toString(),
  )
  val ownerState = NanoflowWidgetOwnerIdentity.decode(rawOwnerState, scope) ?: return null
  return verifiedOwnerContextContinuationNonce(
    ownerState = ownerState,
    pendingBootstrap = pendingBootstrap,
    expectedNonce = expectedNonce,
    nowMs = nowMs,
  )
}

internal fun buildTwaLaunchTelemetryFields(
  launchUrl: Uri,
  appWidgetId: Int?,
  entrySource: NanoFlowEntrySource,
  launchIntent: NanoFlowLaunchIntent,
  providerPackage: String?,
  providerLaunchMode: String,
): Map<String, Any?> {
  val summary = NanoflowBootstrapContract.summarizeLaunchUri(launchUrl)
  val policy = resolveTwaLaunchPolicy(launchUrl)
  return linkedMapOf(
    "appWidgetId" to appWidgetId,
    "entrySource" to entrySource,
    "launchIntent" to launchIntent,
    "launchPath" to summary.routePath,
    "providerLaunchMode" to providerLaunchMode,
    "providerPackage" to providerPackage,
    "widgetLaunch" to (appWidgetId != null),
    "twaSessionPolicy" to policy.sessionPolicy.telemetryValue,
    "bootstrapSession" to (policy.sessionPolicy == TwaLaunchSessionPolicy.ISOLATED_BOOTSTRAP),
    "bootstrapLaunch" to summary.isBootstrap,
    "bootstrapTicketPresent" to summary.hasBootstrapTicket,
    "cacheBustPresent" to summary.hasCacheBust,
    "serviceWorkerBypassPresent" to summary.hasServiceWorkerBypass,
    "bootstrapPhase" to summary.bootstrapPhase,
  )
}

class NanoflowTwaLauncherActivity : LauncherActivity(), LifecycleOwner {
  private val lifecycleRegistry = LifecycleRegistry(this)
  override val lifecycle: Lifecycle
    get() = lifecycleRegistry

  private var cachedLaunchRequest: LaunchRequest? = null
  private var cachedLaunchUri: Uri? = null
  private var launchCoordinator: NanoflowTwaLaunchCoordinator<PreparedLaunch>? = null
  private var splashHoldStartElapsedMs = 0L
  private var isSplashHoldActive = false

  override fun onCreate(savedInstanceState: Bundle?) {
    // 让原生启动窗口和 Web 初始 loader 使用同一套启动面，避免 TWA provider 接管前露出白底窗口。
    // 2026-04-19 深挖补强：久置后 Chrome / CustomTabs service 需要重建 session 时，LauncherActivity
    // 可能会在系统 splash 消退后短暂暴露自己的 windowBackground。这里保留系统 splash，直到
    // handoff 触发 onStop() 或超过保底上限，避免用户把这段空白等待误感知成“白屏卡住”。
    splashHoldStartElapsedMs = SystemClock.elapsedRealtime()
    isSplashHoldActive = true
    installSplashScreen().setKeepOnScreenCondition {
      if (!isSplashHoldActive) {
        return@setKeepOnScreenCondition false
      }

      val elapsedMs = SystemClock.elapsedRealtime() - splashHoldStartElapsedMs
      if (elapsedMs >= LAUNCHER_SPLASH_MAX_HOLD_MS) {
        releaseSplashHold("timeout")
        return@setKeepOnScreenCondition false
      }

      true
    }
    // 2026-04-19 白屏闪退修复：强制向 ABH LauncherActivity 基类传入 null 作为 savedInstanceState。
    // ABH 基类 onCreate 存在以下致命分支：
    //   if (savedInstanceState != null
    //       && savedInstanceState.getBoolean("android.support.customtabs.trusted.BROWSER_WAS_LAUNCHED_KEY")) {
    //       finish();
    //       return;
    //   }
    // 我们的 LauncherActivity 是纯 trampoline（不承载任何需要恢复的 UI 状态），但系统会为
    // Activity 的 task snapshot 自动 onSaveInstanceState；上一次成功 launch 过 Chrome TWA 后
    // mBrowserWasLaunched=true 被写入 state。即使 force-stop 杀进程，ATMS 的 recents task
    // snapshot 仍保留 state Bundle，下次 LAUNCHER intent 进来时系统会把这个 state 喂回来，
    // ABH 基类立刻 finish() → 用户观感 = 点图标白屏闪退、无法进入项目。
    // 传 null 绕过这条恢复路径；LauncherActivity 自己不关心任何恢复的 UI 状态，无副作用。
    super.onCreate(null)
    lifecycleRegistry.handleLifecycleEvent(Lifecycle.Event.ON_CREATE)
    // 启动时补发“已写 outbox、入队前进程被杀”的卸载意图；IO 协程不阻塞 trampoline。
    NanoflowWidgetUninstallRecovery.wake(applicationContext)
    NanoflowWidgetReplayEvidenceShareExporter.cleanupStaleAsync(applicationContext)
    NanoflowWidgetReplayEvidenceVisibilityIndex.refreshCurrentAsync(applicationContext) {
      NanoflowWidgetRefreshWorker.enqueue(applicationContext, "evidence-visibility")
    }
    // TWA Launcher 必须保持纯 trampoline：任何设置页引导都不能插在 launchTwa() 之前，
    // 否则普通桌面图标点击会先露出启动窗口再 finish，用户看到的就是白屏闪退。
    launchFromCurrentIntent()
  }

  override fun onStart() {
    super.onStart()
    lifecycleRegistry.handleLifecycleEvent(Lifecycle.Event.ON_START)
  }

  override fun onResume() {
    super.onResume()
    lifecycleRegistry.handleLifecycleEvent(Lifecycle.Event.ON_RESUME)
  }

  override fun onPause() {
    lifecycleRegistry.handleLifecycleEvent(Lifecycle.Event.ON_PAUSE)
    super.onPause()
  }

  override fun onDestroy() {
    launchCoordinator?.cancel()
    releaseSplashHold("activity-destroyed")
    lifecycleRegistry.handleLifecycleEvent(Lifecycle.Event.ON_DESTROY)
    super.onDestroy()
  }

  override fun onStop() {
    releaseSplashHold("activity-stopped")
    lifecycleRegistry.handleLifecycleEvent(Lifecycle.Event.ON_STOP)
    super.onStop()
  }

  override fun onNewIntent(intent: Intent) {
    super.onNewIntent(intent)
    launchCoordinator?.retireGeneration()
    setIntent(intent)
    resetLaunchCache()
    launchFromCurrentIntent()
  }

  override fun shouldLaunchImmediately(): Boolean = false

  override fun getLaunchingUrl(): Uri {
    return checkNotNull(cachedLaunchUri) {
      "TWA launch URL must be prepared before launchTwa()"
    }
  }

  override fun createTwaLauncher(): TwaLauncher {
    val launchUri = cachedLaunchUri ?: return super.createTwaLauncher()
    val policy = resolveTwaLaunchPolicy(launchUri)
    val sessionId = policy.sessionId ?: return super.createTwaLauncher()
    // ABH 2.5.0's default LauncherActivity session is 96375. B2 uses a fixed bootstrap-only
    // session so retries reuse the minimal bootstrap island without reopening a B1 bootstrap
    // tab that already loaded the full workspace, and without touching the workspace TWA.
    return TwaLauncher(this, null, sessionId, SharedPreferencesTokenStore(this))
  }

  private fun launchFromCurrentIntent() {
    if (isFinishing) {
      return
    }

    val request = resolveLaunchRequest()
    resetReactiveRefreshGateIfNeeded(request)
    scheduleWidgetRefreshBurstIfNeeded(request)
    if (request.appWidgetId == AppWidgetManager.INVALID_APPWIDGET_ID) {
      launchImmediately(request)
      return
    }

    widgetLaunchCoordinator().start(
      prepare = {
        PreparedLaunch(request = request, uri = buildWidgetLaunchUri(applicationContext, request))
      },
      onCommit = ::commitPreparedLaunch,
      onError = { error -> handleLaunchPreparationFailure(request, error) },
    )
  }

  private suspend fun buildWidgetLaunchUri(context: Context, request: LaunchRequest): Uri {
    widgetLaunchUriBuilderForTest?.let { builder ->
      return builder(
        context,
        request.appWidgetId,
        request.entrySource,
        request.launchIntent,
        request.taskIndex,
        request.taskId,
        request.gateEntryId,
      )
    }
    val repository = NanoflowWidgetRepository(context)
    val expectedContinuationNonce = request.ownerContextContinuationNonce
    val continuationNonce = resolveOwnerContextContinuationNonce(
      context = context,
      appWidgetId = request.appWidgetId,
      expectedNonce = expectedContinuationNonce,
    )
    if (expectedContinuationNonce != null && continuationNonce != expectedContinuationNonce) {
      throw IllegalStateException("Widget owner context continuation is no longer current")
    }
    if (continuationNonce != null) {
      val bridgeContext = repository.buildBridgeContext(request.appWidgetId)
      check(
        bridgeContext.bootstrapPhase == NanoflowBootstrapContract.PHASE_REGISTER &&
          bridgeContext.bootstrapNonce == continuationNonce,
      ) { "Widget owner context continuation did not reuse its pending registration" }
      val routeUrl = NanoflowWidgetStore(context).readSummary(request.appWidgetId)?.entryUrl
      return NanoflowBootstrapContract.buildLaunchUri(
        entrySource = NanoFlowEntrySource.TWA,
        launchIntent = request.launchIntent,
        bridgeContext = bridgeContext,
        routeUrl = routeUrl,
        gateEntryId = null,
      )
    }
    return repository.buildLaunchUri(
      appWidgetId = request.appWidgetId,
      preferredEntrySource = request.entrySource,
      launchIntent = request.launchIntent,
      requestedTaskIndex = request.taskIndex,
      requestedTaskId = request.taskId,
      gateEntryId = request.gateEntryId,
    )
  }

  private fun launchImmediately(request: LaunchRequest) {
    val launchUri = NanoflowBootstrapContract.buildLaunchUri(
      request.entrySource,
      request.launchIntent,
      bridgeContext = null,
      gateEntryId = request.gateEntryId,
    )
    commitPreparedLaunch(PreparedLaunch(request = request, uri = launchUri))
  }

  private fun commitPreparedLaunch(preparedLaunch: PreparedLaunch) {
    if (isFinishing) {
      return
    }

    cachedLaunchRequest = preparedLaunch.request
    cachedLaunchUri = preparedLaunch.uri
    logLaunchStarted(preparedLaunch.uri, preparedLaunch.request)
    launchTwa()
  }

  private fun widgetLaunchCoordinator(): NanoflowTwaLaunchCoordinator<PreparedLaunch> {
    return launchCoordinator ?: NanoflowTwaLaunchCoordinator<PreparedLaunch>(lifecycleScope)
      .also { coordinator -> launchCoordinator = coordinator }
  }

  private fun resetReactiveRefreshGateIfNeeded(request: LaunchRequest) {
    if (request.entrySource != NanoFlowEntrySource.WIDGET) {
      return
    }
    if (request.appWidgetId == AppWidgetManager.INVALID_APPWIDGET_ID) {
      return
    }

    NanoflowWidgetReceiver.resetReactiveRefreshGate(
      context = applicationContext,
      reason = "widget-activity-launch",
    )
  }

  private fun scheduleWidgetRefreshBurstIfNeeded(request: LaunchRequest) {
    if (!NanoflowWidgetReceiver.hasInstalledWidgets(applicationContext)) {
      return
    }

    val reason = when (request.entrySource) {
      NanoFlowEntrySource.WIDGET -> "twa-session-from-widget"
      NanoFlowEntrySource.TWA -> "twa-session-from-launcher"
    }
    NanoflowWidgetRefreshWorker.scheduleTwaSessionRefreshBurst(
      context = applicationContext,
      reason = reason,
    )
  }

  private fun resetLaunchCache() {
    cachedLaunchRequest = null
    cachedLaunchUri = null
  }

  private fun releaseSplashHold(reason: String) {
    if (!isSplashHoldActive) {
      return
    }

    if (reason == SPLASH_HOLD_RELEASE_REASON_TIMEOUT) {
      window.setBackgroundDrawableResource(R.drawable.nanoflow_twa_post_splash_timeout)
    }

    isSplashHoldActive = false
    NanoflowWidgetTelemetry.info(
      event = "widget_twa_splash_hold_released",
      fields = mapOf(
        "reason" to reason,
        "elapsedMs" to (SystemClock.elapsedRealtime() - splashHoldStartElapsedMs),
      ),
    )
  }

  private fun logLaunchStarted(launchUrl: Uri, request: LaunchRequest) {
    val providerAction = TwaProviderPicker.pickProvider(packageManager)
    val providerLaunchMode = providerLaunchMode(providerAction.launchMode)

    NanoflowWidgetTelemetry.info(
      event = "widget_twa_launch_started",
      fields = buildLaunchTelemetryFields(
        launchUrl = launchUrl,
        request = request,
        providerPackage = providerAction.provider,
        providerLaunchMode = providerLaunchMode,
      ),
    )
  }

  private fun handleLaunchPreparationFailure(request: LaunchRequest, error: Throwable) {
    // Ticket/bootstrap preparation failures terminate here. Never fall back to an ordinary
    // workspace URL after a failed bridge context, because that could reuse a pending old TWA.
    logLaunchPreparationFailed(request, error)
    releaseSplashHold("launch-preparation-failed")
    if (error is NanoflowWidgetOwnerRecoveryRequiredException && !isFinishing) {
      showOwnerRecoveryDialog(request)
      return
    }
    // A missing ticket must not leave an empty trampoline or pretend binding succeeded.
    if (!isFinishing) {
      Toast.makeText(this, R.string.nanoflow_widget_bootstrap_failed_toast, Toast.LENGTH_LONG).show()
      finish()
    }
  }

  private fun showOwnerRecoveryDialog(request: LaunchRequest) {
    AlertDialog.Builder(this)
      .setTitle(R.string.nanoflow_widget_recovery_confirm_title)
      .setMessage(R.string.nanoflow_widget_recovery_confirm_message)
      .setPositiveButton(R.string.nanoflow_widget_recovery_confirm_action) { _, _ ->
        lifecycleScope.launch {
          try {
            NanoflowWidgetRepository(applicationContext).beginOwnerRecoveryRebind(request.appWidgetId)
          } catch (cancelled: CancellationException) {
            throw cancelled
          } catch (rebindError: Throwable) {
            if (isFinishing || isDestroyed) return@launch
            NanoflowWidgetTelemetry.warn(
              event = "widget_owner_recovery_rebind_failed",
              fields = mapOf("appWidgetId" to request.appWidgetId),
              error = rebindError,
            )
            Toast.makeText(
              this@NanoflowTwaLauncherActivity,
              R.string.nanoflow_widget_bootstrap_failed_toast,
              Toast.LENGTH_LONG,
            ).show()
            finish()
            return@launch
          }
          if (isFinishing || isDestroyed) return@launch
          launchCoordinator?.retireGeneration()
          resetLaunchCache()
          launchFromCurrentIntent()
        }
      }
      .setNegativeButton(R.string.nanoflow_widget_recovery_cancel_action) { _, _ -> finish() }
      .setOnCancelListener { finish() }
      .show()
  }
  private fun logLaunchPreparationFailed(request: LaunchRequest, error: Throwable) {
    val failureBoundary = when (error) {
      is NanoflowWidgetBootstrapTicketUnavailable -> "bootstrap-ticket-unavailable"
      is NanoflowWidgetOwnerRecoveryRequiredException -> "owner-recovery-required"
      else -> "launch-preparation"
    }
    NanoflowWidgetTelemetry.warn(
      event = "widget_twa_launch_prepare_failed",
      fields = mapOf(
        "appWidgetId" to request.appWidgetId,
        "entrySource" to request.entrySource,
        "launchIntent" to request.launchIntent,
        "errorType" to error.javaClass.simpleName,
        "failureBoundary" to failureBoundary,
        "reason" to (error as? NanoflowWidgetBootstrapTicketUnavailable)?.reason,
      ),
    )
  }

  private fun buildLaunchTelemetryFields(
    launchUrl: Uri,
    request: LaunchRequest,
    providerPackage: String?,
    providerLaunchMode: String,
  ): Map<String, Any?> {
    return buildTwaLaunchTelemetryFields(
      launchUrl = launchUrl,
      appWidgetId = request.appWidgetId.takeUnless { it == AppWidgetManager.INVALID_APPWIDGET_ID },
      entrySource = request.entrySource,
      launchIntent = request.launchIntent,
      providerPackage = providerPackage,
      providerLaunchMode = providerLaunchMode,
    )
  }

  private fun resolveLaunchRequest(): LaunchRequest {
    return cachedLaunchRequest ?: run {
      val requestedIntent = intent?.getStringExtra(EXTRA_LAUNCH_INTENT)
        ?.let { value -> NanoFlowLaunchIntent.entries.find { it.name == value } }
        ?: NanoFlowLaunchIntent.OPEN_WORKSPACE
      val safeSelection = selectSafeActivityLaunch(requestedIntent)
      LaunchRequest(
        appWidgetId = intent?.getIntExtra(EXTRA_APP_WIDGET_ID, AppWidgetManager.INVALID_APPWIDGET_ID)
          ?: AppWidgetManager.INVALID_APPWIDGET_ID,
        launchIntent = safeSelection.launchIntent,
        taskIndex = intent?.getIntExtra(NanoflowWidgetReceiver.EXTRA_TASK_INDEX, -1) ?: -1,
        taskId = intent?.getStringExtra(NanoflowWidgetReceiver.EXTRA_TASK_ID)?.takeIf { it.isNotBlank() },
        entrySource = intent?.getStringExtra(EXTRA_ENTRY_SOURCE)
          ?.let { value -> NanoFlowEntrySource.entries.find { it.name == value } }
          ?: NanoFlowEntrySource.TWA,
        // Gate mutations are receiver-only; Activity extras must never carry an entry target.
        gateEntryId = null,
        ownerContextContinuationNonce = intent?.getStringExtra(EXTRA_OWNER_CONTEXT_CONTINUATION_NONCE)
          ?.takeIf { it.isNotBlank() },
      ).also { request ->
        cachedLaunchRequest = request
      }
    }
  }

  private fun providerLaunchMode(launchMode: Int): String {
    return when (launchMode) {
      TwaProviderPicker.LaunchMode.TRUSTED_WEB_ACTIVITY -> "trusted-web-activity"
      TwaProviderPicker.LaunchMode.CUSTOM_TAB -> "custom-tab"
      TwaProviderPicker.LaunchMode.BROWSER -> "browser"
      else -> "unknown"
    }
  }

  private data class LaunchRequest(
    val appWidgetId: Int,
    val launchIntent: NanoFlowLaunchIntent,
    val taskIndex: Int,
    val entrySource: NanoFlowEntrySource,
    val taskId: String? = null,
    val gateEntryId: String? = null,
    val ownerContextContinuationNonce: String? = null,
  )

  private data class PreparedLaunch(
    val request: LaunchRequest,
    val uri: Uri,
  )

  companion object {
    private const val LAUNCHER_SPLASH_MAX_HOLD_MS = 1500L
    private const val SPLASH_HOLD_RELEASE_REASON_TIMEOUT = "timeout"
    private const val EXTRA_APP_WIDGET_ID = "extra.APP_WIDGET_ID"
    private const val EXTRA_LAUNCH_INTENT = "extra.LAUNCH_INTENT"
    private const val EXTRA_ENTRY_SOURCE = "extra.ENTRY_SOURCE"
    private const val EXTRA_GATE_ENTRY_ID = "extra.GATE_ENTRY_ID"
    private const val EXTRA_OWNER_CONTEXT_CONTINUATION_NONCE = "extra.OWNER_CONTEXT_CONTINUATION_NONCE"

    internal var widgetLaunchUriBuilderForTest: (suspend (
      Context,
      Int,
      NanoFlowEntrySource,
      NanoFlowLaunchIntent,
      Int,
      String?,
      String?,
    ) -> Uri)? = null

    internal fun resetLaunchTestState() {
      widgetLaunchUriBuilderForTest = null
    }

    internal suspend fun intentForOwnerContextContinuation(
      context: Context,
      appWidgetId: Int,
    ): Intent {
      val nonce = resolveOwnerContextContinuationNonce(context, appWidgetId)
        ?: error("Widget owner context continuation is not pending")
      return intentForWidget(context, appWidgetId, NanoFlowLaunchIntent.OPEN_WORKSPACE).apply {
        putExtra(EXTRA_OWNER_CONTEXT_CONTINUATION_NONCE, nonce)
      }
    }

    fun intentForWidget(
      context: Context,
      appWidgetId: Int,
      launchIntent: NanoFlowLaunchIntent,
      taskIndex: Int = -1,
      taskId: String? = null,
      gateEntryId: String? = null,
    ): Intent {
      // Keep the installed applicationId and the host class name explicit. Widget PendingIntents
      // are created outside the Activity process; a component/package mismatch otherwise appears
      // as a silent launcher no-op with no receiver broadcast and no app-side log.
      val component = ComponentName(context.packageName, NanoflowTwaLauncherActivity::class.java.name)
      return Intent().apply {
        this.component = component
        setPackage(context.packageName)
        // getActivity() requires NEW_TASK. CLEAR_TASK is intentionally omitted: it is unnecessary
        // for a launcher-triggered widget tap and some OEM hosts silently drop that launch shape.
        addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        data = Uri.parse("nanoflow-widget://launch/$appWidgetId/${launchIntent.queryValue}")
        putExtra(EXTRA_APP_WIDGET_ID, appWidgetId)
        putExtra(EXTRA_LAUNCH_INTENT, launchIntent.name)
        putExtra(EXTRA_ENTRY_SOURCE, NanoFlowEntrySource.WIDGET.name)
        if (taskIndex >= 0) {
          putExtra(NanoflowWidgetReceiver.EXTRA_TASK_INDEX, taskIndex)
        }
        if (!taskId.isNullOrBlank()) {
          putExtra(NanoflowWidgetReceiver.EXTRA_TASK_ID, taskId)
        }
        if (!gateEntryId.isNullOrBlank()) {
          putExtra(EXTRA_GATE_ENTRY_ID, gateEntryId)
        }
      }
    }
  }
}
