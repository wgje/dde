import type { StartupEntryIntent } from '../../../utils/startup-entry-intent';

export type WorkspaceStartupEntryIntentAction =
  | { kind: 'none' }
  | { kind: 'widget-gate-mutation' }
  | { kind: 'open-sidebar-tools'; loadBlackBoxRecorder: boolean };

export interface WorkspaceStartupEntryIntentOptions {
  blackBoxEnabled: boolean;
}

export function resolveWorkspaceStartupEntryIntentAction(
  startupEntryIntent: StartupEntryIntent,
  options: WorkspaceStartupEntryIntentOptions,
): WorkspaceStartupEntryIntentAction {
  // Web 启动意图没有合法的 gate mutation 生产者：真实小组件按钮由原生接收器持久化重放执行。
  // 即使收到伪造的 typed 对象，也只做只读导航，绝不进入持久化写入。
  if (
    startupEntryIntent.intent === 'mark-gate-read'
    || startupEntryIntent.intent === 'mark-gate-complete'
  ) {
    return { kind: 'open-sidebar-tools', loadBlackBoxRecorder: false };
  }

  if (
    startupEntryIntent.intent !== 'open-focus-tools'
    && startupEntryIntent.intent !== 'open-blackbox-recorder'
  ) {
    return { kind: 'none' };
  }

  return {
    kind: 'open-sidebar-tools',
    loadBlackBoxRecorder: startupEntryIntent.intent === 'open-blackbox-recorder'
      && options.blackBoxEnabled,
  };
}
