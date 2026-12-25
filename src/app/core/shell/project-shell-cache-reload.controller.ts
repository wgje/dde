export interface ProjectShellCacheReloadControllerOptions {
  logger: { error(message: string, error: unknown): void };
  reloadWithCheckpoint: () => Promise<void>;
}

export class ProjectShellCacheReloadController {
  private recovering = false;

  constructor(private readonly options: ProjectShellCacheReloadControllerOptions) {}

  async reloadPage(): Promise<void> {
    if (this.recovering) return;
    this.recovering = true;
    try {
      await this.options.reloadWithCheckpoint();
    } catch (error) {
      this.options.logger.error('Deferred view recovery failed', error);
    } finally {
      this.recovering = false;
    }
  }
}
