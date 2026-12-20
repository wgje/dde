export interface WorkspaceShellFocusProbeControllerOptions {
  isEnabled: () => boolean;
  currentUserId: () => string | null;
  ownerFence?: () => string;
  flushWidgetWorkspaceGateRecheck: () => void;
  warmMobileProjectGateSnapshot: () => void;
  flushPendingMobileProjectGateCheck: () => void;
  initializeFocusStartupProbe: () => void;
}

export class WorkspaceShellFocusProbeController {
  private initializedForUser: string | null = null;
  private initializedForOwnerFence: string | null = null;

  constructor(private readonly options: WorkspaceShellFocusProbeControllerOptions) {}

  sync(): void {
    const userId = this.options.currentUserId();
    if (!userId) {
      this.initializedForUser = null;
      this.initializedForOwnerFence = null;
      return;
    }

    const ownerFence = this.options.ownerFence?.() ?? '';
    const isSameOwnerScope = this.initializedForUser === userId
      && this.initializedForOwnerFence === ownerFence;

    if (!this.options.isEnabled()) {
      if (!isSameOwnerScope) {
        this.initializedForUser = userId;
        this.initializedForOwnerFence = ownerFence;
        this.options.initializeFocusStartupProbe();
      }
      return;
    }

    this.options.flushWidgetWorkspaceGateRecheck();
    this.options.warmMobileProjectGateSnapshot();
    this.options.flushPendingMobileProjectGateCheck();

    if (isSameOwnerScope) {
      return;
    }

    this.initializedForUser = userId;
    this.initializedForOwnerFence = ownerFence;
    this.options.initializeFocusStartupProbe();
    this.options.flushWidgetWorkspaceGateRecheck();
  }
}
