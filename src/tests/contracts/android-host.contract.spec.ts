import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

function readText(relativePath: string): string {
  return fs.readFileSync(path.join(process.cwd(), relativePath), 'utf8');
}

function sliceBetween(source: string, startToken: string, endToken: string): string {
  const start = source.indexOf(startToken);
  const end = source.indexOf(endToken, start + startToken.length);

  expect(start).toBeGreaterThanOrEqual(0);
  expect(end).toBeGreaterThan(start);

  return source.slice(start, end);
}

describe('android host contract', () => {
  it('declares the TWA launcher, bootstrap callback, and widget provider in the manifest', () => {
    const manifest = readText('android/app/src/main/AndroidManifest.xml');
    const build = readText('android/app/build.gradle.kts');

    expect(manifest).toContain('NanoflowTwaLauncherActivity');
    expect(manifest).toContain('NanoflowWidgetBootstrapActivity');
    expect(manifest).toContain('NanoflowWidgetReceiver');
    expect(manifest).toContain('android.support.customtabs.trusted.DEFAULT_URL');
    expect(manifest).toContain('android:scheme="nanoflow-widget"');
    expect(build).toContain('ANDROID_TWA_PACKAGE_NAME');
    expect(build).toContain('NANOFLOW_WEB_ORIGIN');
    expect(build).toContain('NG_APP_SUPABASE_URL');
    expect(build).toContain('androidbrowserhelper');
  });

  it('protects exported widget actions with BIND_APPWIDGET', () => {
    const manifest = readText('android/app/src/main/AndroidManifest.xml');
    const receiver = readText('android/app/src/main/java/app/nanoflow/host/NanoflowWidgetReceiver.kt');

    const receiverBlock = sliceBetween(
      manifest,
      'android:name="app.nanoflow.host.NanoflowWidgetReceiver"',
      '</receiver>',
    );
    expect(receiverBlock).toContain('android:exported="true"');
    expect(receiverBlock).toContain('android:permission="android.permission.BIND_APPWIDGET"');

    // Every custom action stays on the protected receiver; none may move to an unprotected component.
    for (const action of [
      'ACTION_CLICK_OPEN_APP',
      'ACTION_CLICK_OPEN_FOCUS_TOOLS',
      'ACTION_CLICK_GATE_BLOCKED',
      'ACTION_CLICK_ITEM',
      'ACTION_FORCE_REFRESH',
    ]) {
      expect(receiver).toContain(`${action} ->`);
    }
    expect(receiver).toContain('Intent(context, NanoflowWidgetReceiver::class.java)');

    // Navigation stays on the explicit Activity path, not the exported receiver.
    expect(receiver).toContain('NanoflowTwaLauncherActivity.intentForWidget');
  });

  it('keeps widget launches on the TWA path without launcher watchdog fallback code', () => {
    const launcher = readText('android/app/src/main/java/app/nanoflow/host/NanoflowTwaLauncherActivity.kt');
    const launchFlow = sliceBetween(
      launcher,
      'private fun launchFromCurrentIntent() {',
      '\n  private fun widgetLaunchCoordinator()',
    );

    expect(launcher).toContain('class NanoflowTwaLauncherActivity : LauncherActivity()');
    expect(launcher).toContain('override fun shouldLaunchImmediately(): Boolean = false');
    expect(launcher).toContain('logLaunchStarted(preparedLaunch.uri, preparedLaunch.request)');
    expect(launcher).toContain('launchTwa()');
    expect(launcher).toContain('widget_twa_launch_started');
    expect(launcher).not.toContain('widget_twa_launch_timeout');
    expect(launcher).not.toContain('widget_twa_cct_fallback_launching');
    expect(launcher).not.toContain('widget_twa_cct_fallback_failed');
    expect(launcher).not.toContain('CustomTabsIntent');
    expect(launcher).not.toContain('TWA_LAUNCH_TIMEOUT_MS');
    expect(launcher).not.toContain('scheduleLaunchWatchdog');
    expect(launcher).not.toContain('handleLaunchTimeout');
    expect(launchFlow.indexOf('launchTwa()')).toBeGreaterThan(launchFlow.indexOf('logLaunchStarted()'));
    expect(launchFlow).not.toContain('finish()');
    expect(launchFlow).not.toContain('startActivity(');
    expect(launchFlow).not.toContain('maybePromptOnLaunch');
  });

  it('bypasses the ABH saved-state finish branch that caused app-icon white flashes', () => {
    const launcher = readText('android/app/src/main/java/app/nanoflow/host/NanoflowTwaLauncherActivity.kt');
    const onCreate = sliceBetween(
      launcher,
      'override fun onCreate(savedInstanceState: Bundle?) {',
      '\n  override fun onDestroy()',
    );
    const superOnCreateArgs = Array.from(onCreate.matchAll(/super\.onCreate\(([^)]*)\)/g))
      .map(match => match[1].trim());

    expect(superOnCreateArgs).toEqual(['null']);
    expect(onCreate).toContain('launchFromCurrentIntent()');
    expect(onCreate.indexOf('launchFromCurrentIntent()')).toBeGreaterThan(onCreate.indexOf('super.onCreate(null)'));
    expect(onCreate).not.toContain('super.onCreate(savedInstanceState)');
    expect(onCreate).not.toMatch(/\n\s*finish\(\)\s*\n/);
  });

  it('keeps MIUI autostart repair out of the TWA launcher path', () => {
    const launcher = readText('android/app/src/main/java/app/nanoflow/host/NanoflowTwaLauncherActivity.kt');
    const guide = readText('android/app/src/main/java/app/nanoflow/host/MiuiAutostartGuide.kt');
    const onCreate = sliceBetween(
      launcher,
      'override fun onCreate(savedInstanceState: Bundle?) {',
      '\n  override fun onDestroy()',
    );

    expect(onCreate).toContain('super.onCreate(null)');
    expect(onCreate).toContain('launchFromCurrentIntent()');
    expect(onCreate).not.toContain('MiuiAutostartGuide.maybePromptOnLaunch');
    expect(onCreate).not.toMatch(/\n\s*finish\(\)\s*\n/);
    expect(launcher).not.toContain('MiuiAutostartGuide');
    expect(launcher).not.toContain('startActivity(');
    expect(guide).toContain('不能放进 NanoflowTwaLauncherActivity 的主启动链路');
  });

  it('uses authenticated web bootstrap instead of native widget-register calls', () => {
    const contract = readText('android/app/src/main/java/app/nanoflow/host/NanoflowBootstrapContract.kt');
    const repository = readText('android/app/src/main/java/app/nanoflow/host/NanoflowWidgetRepository.kt');
    const callbackTelemetry = readText(
      'android/app/src/main/java/app/nanoflow/host/NanoflowWidgetBootstrapCallbackTelemetry.kt',
    );
    const bootstrapActivity = readText('android/app/src/main/java/app/nanoflow/host/NanoflowWidgetBootstrapActivity.kt');
    const bootstrapCoordinator = readText('android/app/src/main/java/app/nanoflow/host/NanoflowWidgetBootstrapCoordinator.kt');
    const bindingService = readText('src/services/widget-binding.service.ts');
    const bootstrapProtocol = readText('src/widget-bootstrap/widget-bootstrap-protocol.client.ts');
    const workspaceShell = readText('src/workspace-shell.component.ts');
    // shell graph 装配已下切：委托入口保留在 controller-graph.factory，
    // startupEntryRegistry/startupTemplateSurfaces 的实际装配在 builder factory
    const workspaceShellGraphEntry = readText('src/app/core/shell/workspace-shell-controller-graph.factory.ts');
    const workspaceShellGraph = readText('src/app/core/shell/workspace-shell-controller-graph-builder.factory.ts');
    const startupTemplateSurfaces = readText('src/app/core/shell/workspace-shell-startup-template-surfaces.factory.ts');
    const startupEntryRegistry = readText('src/app/core/shell/workspace-shell-startup-entry-registry.factory.ts');
    const startupEntryOptions = readText('src/app/core/shell/workspace-shell-startup-entry-options.factory.ts');
    const startupEntryDelegates = readText('src/app/core/shell/workspace-shell-startup-entry-delegates.factory.ts');
    const startupEntryControllers = readText('src/app/core/shell/workspace-shell-startup-entry-controllers.factory.ts');
    const startupEntryFactory = readText('src/app/core/shell/workspace-shell-startup-entry-intent.factory.ts');
    const androidWidgetLazyLoad = readText('src/app/core/shell/workspace-shell-android-widget-lazy-load.controller.ts');
    const startupEntryIntent = readText('src/utils/startup-entry-intent.ts');

    expect(contract).toContain('PARAM_WIDGET_BOOTSTRAP');
    expect(contract).toContain('PARAM_CALLBACK_URI');
    expect(contract).toContain('PARAM_DEVICE_SECRET');
    expect(contract).toContain('PARAM_CLIENT_VERSION');
    expect(contract).toContain('PARAM_BOOTSTRAP_NONCE');
    expect(contract).toContain('PARAM_SUPABASE_URL');
    expect(contract).toContain('nanoflow-widget');
    expect(repository).toContain('buildLaunchUri');
    expect(repository).toContain('consumeBootstrapUri');
    expect(repository).toContain('consumeOwnerContextBootstrapUri');
    expect(callbackTelemetry).toContain('widget_bootstrap_callback_accepted');
    expect(callbackTelemetry).toContain('widget_bootstrap_callback_rejected');
    expect(repository).not.toContain('widget-register');
    // Consumption is wrapped now: the durable bootstrap follow-up must run only after the
    // repository accepted the callback, and the coordinator must stay off native widget-register.
    const consumeIndex = bootstrapCoordinator.indexOf('consume = { uri ->');
    const wrappedConsumeIndex = bootstrapCoordinator.indexOf(
      'repository.consumeBootstrapUri(uri)',
      consumeIndex,
    );
    const acceptedIndex = bootstrapCoordinator.indexOf('if (consumption.accepted)', consumeIndex);
    const durableScheduleIndex = bootstrapCoordinator.indexOf(
      'NanoflowWidgetTargetedRefresh.enqueueAcceptedBootstrapRefresh(',
      consumeIndex,
    );
    expect(consumeIndex).toBeGreaterThanOrEqual(0);
    expect(wrappedConsumeIndex).toBeGreaterThan(consumeIndex);
    expect(acceptedIndex).toBeGreaterThan(wrappedConsumeIndex);
    expect(durableScheduleIndex).toBeGreaterThan(acceptedIndex);
    const localRenderIndex = bootstrapCoordinator.indexOf(
      'processScope.launch { renderCommittedBinding(appContext, repository, ticket) }',
      acceptedIndex,
    );
    expect(durableScheduleIndex).toBeGreaterThan(acceptedIndex);
    expect(localRenderIndex).toBeGreaterThan(durableScheduleIndex);
    expect(bootstrapCoordinator).toMatch(
      /NanoflowWidgetTargetedRefresh\.enqueueAcceptedBootstrapRefresh\(\s*appContext,\s*consumption\.appWidgetId,\s*consumption\.bindingGeneration,\s*consumption\.renderTicket\?\.bindingEpoch,\s*\)/,
    );
    expect(bootstrapActivity).not.toContain('getWorkInfoByIdLiveData');
    expect(bootstrapCoordinator).not.toContain('widget-register');
    expect(bootstrapActivity).toContain('returnToWidgetHostSurface');
    expect(bootstrapActivity).toContain('Intent.ACTION_MAIN');
    expect(bootstrapActivity).toContain('Intent.CATEGORY_HOME');
    expect(bindingService).toContain('new WidgetBootstrapProtocolClient({');
    expect(bindingService).toContain('return this.androidWidgetBootstrapProtocol().registerDevice(params);');
    expect(bindingService).toContain('return this.androidWidgetBootstrapProtocol().completeAndroidBootstrap(request);');
    expect(bootstrapProtocol).toContain("platform: 'android-widget'");
    expect(bootstrapProtocol).toContain('persistRuntimeBinding: false');
    expect(bootstrapProtocol).toContain('callbackIntentUrl');
    expect(bootstrapProtocol).toContain("ANDROID_WIDGET_HOST_PACKAGE = 'app.nanoflow.twa'");
    expect(bootstrapProtocol).toContain('package=${hostPackage}');
    expect(startupEntryIntent).toContain('resolveAndroidWidgetBootstrapRequest');
    expect(startupEntryIntent).toContain('widgetBootstrapReturnUri');
    expect(workspaceShell).toContain('createWorkspaceShellControllerGraph');
    expect(workspaceShellGraphEntry).toContain('createWorkspaceShellControllerGraphFromContext');
    expect(workspaceShellGraph).toContain('createWorkspaceShellStartupEntryRegistry');
    expect(workspaceShellGraph).toContain('createWorkspaceShellStartupTemplateSurfaces');
    expect(workspaceShellGraph).toContain('startupEntryRegistry.registerStartupEntryControllers');
    expect(startupTemplateSurfaces).toContain('createWorkspaceShellStartupEntrySurface');
    expect(startupTemplateSurfaces).toContain('options.registerStartupEntryControllers?.(startupEntryControllers)');
    expect(startupTemplateSurfaces).toContain('createWorkspaceShellTemplateSurface');
    expect(startupEntryRegistry).toContain('current = controllers');
    expect(startupEntryOptions).toContain('export function createWorkspaceShellStartupEntrySurface');
    expect(startupEntryOptions).toContain('return createWorkspaceShellStartupEntryDelegate({');
    expect(startupEntryOptions).toContain('export function createWorkspaceShellStartupEntryDelegate');
    expect(startupEntryOptions).toContain('return createWorkspaceShellStartupEntryDelegates(');
    expect(startupEntryDelegates).toContain('createWorkspaceShellStartupEntryControllers');
    expect(startupEntryControllers).toContain('createWorkspaceShellStartupEntryIntentResolver');
    expect(startupEntryFactory).toContain("from '../../../utils/startup-entry-intent'");
    expect(startupEntryControllers).toContain('pendingAndroidWidgetBootstrap');
    expect(startupEntryOptions).toMatch(
      /completeAndroidBootstrap:\s*\(?request\)?\s*=>\s*options\.widgetBinding\.completeAndroidBootstrap\(request\)/,
    );
    expect(androidWidgetLazyLoad).toContain(
      'completeAndroidWidgetBootstrap: (bootstrapRequest, generation) =>',
    );
    expect(androidWidgetLazyLoad).toContain('this.complete(bootstrapRequest, generation)');
  });

  it('keeps Android dirty push handling compatible with both payload variants', () => {
    const messagingService = readText('android/app/src/main/java/app/nanoflow/host/NanoflowFirebaseMessagingService.kt');

    expect(messagingService).toContain('message.data["type"]');
    expect(messagingService).toContain('message.data["action"]');
    expect(messagingService).toContain('widget_dirty');
    expect(messagingService).toContain('widget-refresh');
  });

  it('routes widget gate read and complete actions through a receiver-backed PendingIntent', () => {
    const manifest = readText('android/app/src/main/AndroidManifest.xml');
    const receiver = readText('android/app/src/main/java/app/nanoflow/host/NanoflowWidgetReceiver.kt');
    const renderer = readText('android/app/src/main/java/app/nanoflow/host/NanoflowWidgetRenderer.kt');

    expect(manifest).toContain('NanoflowWidgetActionActivity');
    expect(receiver).toContain('fun gateActionClickTemplatePendingIntent');
    expect(receiver).toContain('PendingIntent.getBroadcast');
    expect(receiver).toContain('action = ACTION_CLICK_ITEM');
    expect(receiver).toContain('ITEM_TYPE_GATE_ACTION');
    expect(renderer).toContain('NanoflowWidgetReceiver.gateActionClickTemplatePendingIntent');
  });

  it('advances the displayed gate entry immediately when widget read starts cooldown', () => {
    const repository = readText('android/app/src/main/java/app/nanoflow/host/NanoflowWidgetRepository.kt');

    expect(repository).toContain('resolveNextGateEntryIdForBlackBox');
    expect(repository).toContain('filterNot { it.entryId == entryId }');
    expect(repository).toContain('BlackBoxEntryAction.READ -> resolveNextGateEntryIdForBlackBox(candidateEntries, now)');
  });

  it('keeps widget gate read entries quiet only during the cooldown window', () => {
    const repository = readText('android/app/src/main/java/app/nanoflow/host/NanoflowWidgetRepository.kt');

    expect(repository).toContain('GATE_READ_REAPPEAR_COOLDOWN_MS');
    expect(repository).toContain('return resolveRenderableGateEntriesForBlackBox(summary.blackBox, privacyMode)');
    expect(repository).toContain('internal fun resolveRenderableGateEntriesForBlackBox(');
    expect(repository).toContain('private fun isGateReadCoolingDown(preview: WidgetGatePreview): Boolean');
    expect(repository).toContain('scheduleGateReadCooldownRefreshFromSummary(appWidgetId, reconciledSummary)');
    expect(repository).toContain('summary.blackBox.nextReviewAt');
    expect(repository).toMatch(
      /isGateReadCoolingDownForBlackBox\(preview, now\)[\s\S]*?preferRicherGatePreviewForBlackBox\(entries\[renderableIndex\], preview\)[\s\S]*?fallbackEntries\.add\(preview\)/,
    );
    expect(repository).toContain('return summary.blackBox.pendingCount.coerceAtLeast(0)');
    expect(repository).toContain('BlackBoxEntryAction.READ -> (blackBox.pendingCount - 1).coerceAtLeast(0)');
    expect(repository).toContain('gateEntries.isEmpty()');
    expect(repository).toContain('&& gateQueueCount == 0');
  });

  it('keeps widget gate actions local-first without success toasts or remote blocking', () => {
    const handler = readText('android/app/src/main/java/app/nanoflow/host/NanoflowWidgetGateActionHandler.kt');
    const factory = readText('android/app/src/main/java/app/nanoflow/host/NanoflowWidgetActionFactory.kt');
    const worker = readText('android/app/src/main/java/app/nanoflow/host/NanoflowWidgetRefreshWorker.kt');

    expect(handler).toContain('submitRemoteAction');
    expect(handler).toContain('partialUpdate = true');
    expect(handler).toContain('scheduleGateReadCooldownRefresh');
    expect(handler).not.toContain('remoteActionScope.launch');
    expect(factory).toContain('displayedGateEntryIsActionable');
    expect(worker).toContain('GATE_READ_COOLDOWN_REFRESH_WORK_PREFIX');
    expect(worker).toContain('GATE_READ_REAPPEAR_COOLDOWN_MS');
    expect(worker).toContain('setInitialDelay(delayMs.coerceAtLeast(0L), TimeUnit.MILLISECONDS)');
    expect(handler).not.toContain('已标记为已读');
    expect(handler).not.toContain('已标记为完成');
  });

  it('rebuilds MIUI gate host state when stale empty content would hide pending black box entries', () => {
    const receiver = readText('android/app/src/main/java/app/nanoflow/host/NanoflowWidgetReceiver.kt');
    const renderer = readText('android/app/src/main/java/app/nanoflow/host/NanoflowWidgetRenderer.kt');

    expect(receiver).toContain('stateToken: String? = null');
    expect(receiver).toContain('nanoflow://widget/actions/$appWidgetId/$listKind$identitySuffix');
    expect(receiver).toContain('!shouldForceNanoflowWidgetFullUpdate(model)');
    expect(receiver).toContain('internal fun shouldForceNanoflowWidgetFullUpdate(model: WidgetRenderModel): Boolean');
    expect(receiver).toContain('if (model.sizeTier == WidgetSizeTier.SMALL)');
    expect(receiver).toContain('if (!model.isGateMode)');
    expect(receiver).toContain('if (model.contentCards.firstOrNull()?.isGateEmptyState == true)');
    expect(receiver).toContain('return model.displayedGateEntryId?.isNotBlank() == true');
    expect(renderer).toContain('stateToken = buildContentAdapterStateToken(model)');
    expect(renderer).toContain('stateToken = buildGateActionsAdapterStateToken(model)');
    expect(renderer).toContain('private fun buildContentAdapterStateToken(model: WidgetRenderModel): String');
    expect(renderer).toContain('model.displayedGateEntryId');
    expect(renderer).toContain('model.blackBoxCount.toString()');
  });

  it('primes web Gate sync when Android widget opens the workspace', () => {
    const startupEntryOptions = readText('src/app/core/shell/workspace-shell-startup-entry-options.factory.ts');
    const widgetWorkspaceGate = readText('src/app/core/shell/workspace-shell-widget-workspace-gate.controller.ts');
    const probe = readText('src/services/focus-startup-probe.service.ts');

    expect(startupEntryOptions).toContain('primeWidgetWorkspaceGateSync: () =>');
    expect(startupEntryOptions).toContain('options.focusStartupProbe.primeWidgetWorkspaceGateSync()');
    expect(widgetWorkspaceGate).toContain('this.options.primeWidgetWorkspaceGateSync()');
    expect(widgetWorkspaceGate).toContain('this.refreshFocusSessionFromCloud(currentUserId)');
    expect(probe).toContain('primeWidgetWorkspaceGateSync()');
    expect(probe).toContain("source: remoteFirst ? 'widget-open-workspace' : options.source");
  });

  it('keeps recent focus push hints from being overwritten by stale summary refreshes', () => {
    const store = readText('android/app/src/main/java/app/nanoflow/host/NanoflowWidgetStore.kt');
    const repository = readText('android/app/src/main/java/app/nanoflow/host/NanoflowWidgetRepository.kt');

    expect(store).toContain('persistPendingFocusActiveHint');
    expect(store).toContain('readPendingFocusActiveHint');
    expect(store).toContain('clearPendingFocusActiveHint');
    expect(repository).toContain('FOCUS_HINT_GRACE_MS');
    expect(repository).toContain('resolveEffectiveSummaryWithFocusHint');
    expect(repository).toContain('cloud-pending-local-hint');
    expect(repository).toContain('store.clearPendingFocusActiveHint(appWidgetId)');
    expect(repository).toContain('hintProjection = if (attempt.focusSelection != null)');
    expect(repository).toContain('NanoflowWidgetFocusProjection(scopedSummary)');
    expect(repository).toContain('resolveEffectiveSummaryWithFocusHint(appWidgetId, normalizedSummary, requestedSessionId = focusSessionId)');
  });

  it('keeps optimistic focus wait order from being overwritten by stale summary refreshes', () => {
    const store = readText('android/app/src/main/java/app/nanoflow/host/NanoflowWidgetStore.kt');
    const repository = readText('android/app/src/main/java/app/nanoflow/host/NanoflowWidgetRepository.kt');

    expect(store).toContain('readPendingFocusMutation');
    expect(repository).toContain('FOCUS_MUTATION_GRACE_MS');
    expect(repository).toContain('resolvePendingFocusMutation');
    expect(repository).toContain('cloud-pending-local-focus-mutation');
    expect(repository).toContain('pendingFocusMutationActionKey(appWidgetId)');
    expect(repository).toContain('pendingFocusMutationIssuedAtKey(appWidgetId)');
    expect(repository).toContain('this[pendingFocusMutationActionKey(appWidgetId)] = FOCUS_MUTATION_WAIT');
    expect(repository).toContain('clearExpectedAuthoritativeFocusState');
  });

  it('keeps focus widget complete/wait actions local-first and refreshable', () => {
    const layout = readText('android/app/src/main/res/layout/nano_widget_large.xml');
    const factory = readText('android/app/src/main/java/app/nanoflow/host/NanoflowWidgetActionFactory.kt');
    const receiver = readText('android/app/src/main/java/app/nanoflow/host/NanoflowWidgetReceiver.kt');
    const focusMutationCoordinator = readText('android/app/src/main/java/app/nanoflow/host/NanoflowWidgetFocusMutationCoordinator.kt');
    const renderer = readText('android/app/src/main/java/app/nanoflow/host/NanoflowWidgetRenderer.kt');
    const strings = readText('android/app/src/main/res/values/strings.xml');
    const repository = readText('android/app/src/main/java/app/nanoflow/host/NanoflowWidgetRepository.kt');
    const waitRefresh = readText('android/app/src/main/java/app/nanoflow/host/NanoflowWidgetFocusWaitRefresh.kt');
    const actionListNotifier = readText('android/app/src/main/java/app/nanoflow/host/NanoflowWidgetActionListNotifier.kt');

    expect(layout).toContain('nano_widget_focus_actions_list');
    expect(layout).toContain('nano_widget_focus_wait_presets_list');
    expect(factory).toContain('LIST_KIND_FOCUS_ACTIONS');
    expect(factory).toContain('LIST_KIND_FOCUS_WAIT_PRESETS');
    expect(factory).toContain('FOCUS_ACTION_COMPLETE');
    expect(factory).toContain('FOCUS_ACTION_WAIT');
    expect(factory).toContain('FOCUS_ACTION_WAIT_PRESET');
    expect(renderer).toContain('renderFocusWaitPresetList');
    expect(renderer).toContain('nanoflow_widget_focus_wait_menu_label');
    expect(strings).toContain('name="nanoflow_widget_focus_wait_menu_label"');
    expect(actionListNotifier).toContain('R.id.nano_widget_focus_actions_list');
    expect(actionListNotifier).toContain('R.id.nano_widget_focus_wait_presets_list');
    expect(receiver).toContain('NanoflowWidgetActionListNotifier.notify(');
    expect(receiver).toContain('NanoflowWidgetFocusMutationProcessCoordinator.submitFocusAction');
    expect(focusMutationCoordinator).toContain('repository.completeFrontFocusTask');
    expect(focusMutationCoordinator).toContain('repository.suspendFrontFocusTask');
    expect(repository).toContain('applyOptimisticFocusCompletion');
    expect(repository).toContain('applyOptimisticFocusWait');
    expect(repository).toContain('NanoflowWidgetFocusWaitRefresh.schedule(context, appWidgetId, durableSummary)');
    expect(waitRefresh).toContain('NanoflowWidgetTargetedRefresh');
  });

  it('rolls back optimistic wait preset state when remote wait submission is rejected', () => {
    const coordinator = readText('android/app/src/main/java/app/nanoflow/host/NanoflowWidgetFocusMutationCoordinator.kt');
    const waitStart = coordinator.indexOf('private suspend fun executeWait(');
    const waitEnd = coordinator.indexOf('private suspend fun executeSelectTask(', waitStart);
    const waitFlow = coordinator.slice(waitStart, waitEnd);

    expect(waitFlow).toContain('repository.applyOptimisticFocusWait');
    expect(waitFlow).toContain('repository.suspendFrontFocusTask');
    expect(waitFlow).toContain('rollbackFocus(context, repository, appWidgetId, optimisticSnapshot, generation)');
    expect(coordinator).toContain('repository.rollbackOptimisticFocusPromotion(appWidgetId, snapshot)');
    const outcomes = readText('android/app/src/main/java/app/nanoflow/host/NanoflowWidgetFocusReceiptSettlement.kt');
    expect(waitFlow).toContain('if (outcome == WidgetFocusRemoteOutcome.CONFIRMED)');
    expect(waitFlow).toContain('outcome.failureReason("focus-wait-front")');
    expect(outcomes).toContain('if (this == REJECTED) "$action-rejected" else "$action-retry"');
  });

  it('keeps the focus widget advertised as a 4x2 launcher widget', () => {
    const widgetInfo = readText('android/app/src/main/res/xml/nanoflow_focus_widget_info.xml');
    const focusLayout = readText('android/app/src/main/res/layout/nano_widget_large.xml');
    const tabItem = readText('android/app/src/main/res/layout/nano_widget_tab_item.xml');
    const focusActionItem = readText('android/app/src/main/res/layout/nano_widget_focus_action_item.xml');
    const rootFocus = readText('android/app/src/main/res/drawable/nano_widget_root_focus.xml');

    expect(widgetInfo).toContain('android:minWidth="180dp"');
    expect(widgetInfo).toContain('android:minHeight="110dp"');
    expect(widgetInfo).toContain('android:targetCellWidth="4"');
    expect(widgetInfo).toContain('android:targetCellHeight="2"');
    expect(focusLayout).toContain('android:paddingStart="16dp"');
    expect(focusLayout).toContain('android:paddingTop="14dp"');
    expect(focusLayout).toContain('android:columnWidth="60dp"');
    expect(focusLayout).toContain('android:horizontalSpacing="10dp"');
    expect(focusLayout).toContain('android:layout_height="76dp"');
    expect(focusLayout).toContain('android:stretchMode="columnWidth"');
    expect(focusLayout).toContain('android:layout_width="164dp"');
    expect(focusLayout).toContain('android:columnWidth="72dp"');
    expect(focusLayout).toContain('android:numColumns="2"');
    expect(tabItem).toContain('android:layout_width="match_parent"');
    expect(tabItem).toContain('android:layout_height="72dp"');
    expect(tabItem).toContain('android:maxLines="1"');
    expect(tabItem).toContain('android:textSize="10sp"');
    expect(focusActionItem).toContain('android:layout_height="34dp"');
    expect(focusActionItem).toContain('android:minHeight="28dp"');
    expect(focusActionItem).toContain('android:textSize="12sp"');
    expect(rootFocus).toContain('@drawable/nano_widget_blueprint_grid');
    expect(rootFocus).toContain('android:radius="28dp"');
  });

  it('keeps Android widget bootstrap callbacks and gate RemoteViews launcher-safe', () => {
    const bindingService = readText('src/services/widget-binding.service.ts');
    const bootstrapProtocol = readText('src/widget-bootstrap/widget-bootstrap-protocol.client.ts');
    const gateLayout = readText('android/app/src/main/res/layout/nano_widget_large_gate.xml');

    expect(bindingService).toContain('return this.androidWidgetBootstrapProtocol().completeAndroidBootstrap(request);');
    expect(bindingService).not.toContain('callbackUrl.hash = callbackParams.toString()');
    expect(bootstrapProtocol).toContain('callbackUrl.search = callbackParams.toString()');
    expect(bootstrapProtocol).not.toContain('callbackUrl.hash = callbackParams.toString()');
    expect(gateLayout).toContain('<ListView');
    expect(gateLayout).not.toContain('<AdapterViewFlipper');
    expect(gateLayout).toContain('android:id="@+id/nano_widget_content_list"');
  });

  it('repairs missing widget bearer tokens through bootstrap instead of showing login-required UI', () => {
    const store = readText('android/app/src/main/java/app/nanoflow/host/NanoflowWidgetStore.kt');
    const repository = readText('android/app/src/main/java/app/nanoflow/host/NanoflowWidgetRepository.kt');

    expect(store).toContain('private fun readSecureBinding(): StoredWidgetBinding?');
    expect(store).toContain('securePreferences.getString("binding.widgetToken", null)?.trim()?.takeIf(String::isNotEmpty)');
    expect(store).toContain('.putString("binding.widgetToken", normalizedWidgetToken)');
    expect(repository).toContain('"WIDGET_TOKEN_REQUIRED",');
    expect(repository).toContain('val normalizedBearerToken = bearerToken.trim()');
    expect(repository).toContain('require(normalizedBearerToken.isNotBlank())');
    expect(repository).toContain('setRequestProperty("Authorization", "Bearer $normalizedBearerToken")');
  });
});
