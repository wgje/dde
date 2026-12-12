type WorkspaceShellAuthCoordinatorLike = {
  retryBootstrap(): void;
  handleLogin(event?: Event, opts?: { closeSettings?: boolean }): Promise<void>;
  handleSignup(event?: Event): Promise<void>;
  handleResetPassword(event?: Event): Promise<void>;
  switchToSignup(): void;
  switchToLogin(): void;
  switchToResetPassword(): void;
  startRelogin(): void;
  /** 当前会话邮箱；用于重新登录时预填，不发起认证。 */
  sessionEmail?: () => string | null;
  handleMigrationComplete(): void;
  closeMigrationModal(): void;
};

type WorkspaceShellAuthModalLike = {
  handleLoginFromModal(data: { email: string; password: string }): Promise<void>;
  handleSignupFromModal(data: {
    email: string;
    password: string;
    confirmPassword: string;
  }): Promise<void>;
  handleResetPasswordFromModal(email: string): Promise<void>;
  handleLocalModeFromModal(): Promise<void>;
};

type WorkspaceShellLoginModalOpener = {
  openLoginModal(options?: { initialEmail?: string | null }): Promise<void>;
};

export interface WorkspaceShellAuthActionsControllerOptions {
  authCoord: WorkspaceShellAuthCoordinatorLike;
  authModal: WorkspaceShellAuthModalLike;
  signOutController: { signOut(): Promise<void> };
  modalCoord: WorkspaceShellLoginModalOpener;
}

export class WorkspaceShellAuthActionsController<
  TOptions extends WorkspaceShellAuthActionsControllerOptions =
    WorkspaceShellAuthActionsControllerOptions,
> {
  constructor(protected readonly options: TOptions) {}

  retryBootstrap(): void {
    this.options.authCoord.retryBootstrap();
  }

  handleLogin(event?: Event, opts?: { closeSettings?: boolean }): Promise<void> {
    return this.options.authCoord.handleLogin(event, opts);
  }

  handleSignup(event?: Event): Promise<void> {
    return this.options.authCoord.handleSignup(event);
  }

  handleResetPassword(event?: Event): Promise<void> {
    return this.options.authCoord.handleResetPassword(event);
  }

  switchToSignup(): void {
    this.options.authCoord.switchToSignup();
  }

  switchToLogin(): void {
    this.options.authCoord.switchToLogin();
  }

  switchToResetPassword(): void {
    this.options.authCoord.switchToResetPassword();
  }

  signOut(): Promise<void> {
    return this.options.signOutController.signOut();
  }

  startRelogin(): void {
    this.options.authCoord.startRelogin();
    // 侧栏按钮此前只切换 isReloginMode，而唯一消费者没有界面，点击后看不出变化。
    // 复用现有登录弹窗入口；重复打开与加载失败反馈由 modalCoord 统一处理。
    // 只预填当前会话邮箱，不把其他账号的邮箱带入登录框。
    const email = this.options.authCoord.sessionEmail?.() ?? null;
    void this.options.modalCoord.openLoginModal({ initialEmail: email });
  }

  handleLoginFromModal(data: { email: string; password: string }): Promise<void> {
    return this.options.authModal.handleLoginFromModal(data);
  }

  handleSignupFromModal(data: {
    email: string;
    password: string;
    confirmPassword: string;
  }): Promise<void> {
    return this.options.authModal.handleSignupFromModal(data);
  }

  handleResetPasswordFromModal(email: string): Promise<void> {
    return this.options.authModal.handleResetPasswordFromModal(email);
  }

  handleLocalModeFromModal(): Promise<void> {
    return this.options.authModal.handleLocalModeFromModal();
  }

  handleMigrationComplete(): void {
    this.options.authCoord.handleMigrationComplete();
  }

  closeMigrationModal(): void {
    this.options.authCoord.closeMigrationModal();
  }
}
