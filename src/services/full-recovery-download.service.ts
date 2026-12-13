import { Injectable, inject, signal } from '@angular/core';
import { AuthService } from './auth.service';
import { DisasterBackupService } from './disaster-backup.service';
import { LoggerService } from './logger.service';
import { ProjectStateService } from './project-state.service';
import { ToastService } from './toast.service';

/**
 * Exports the complete local recovery package without changing Gate or queue state.
 * The operation is owner-fenced and serialised so a recovery click cannot race a user switch
 * or create two downloads. It deliberately does not call any Gate mutation method.
 */
@Injectable({ providedIn: 'root' })
export class FullRecoveryDownloadService {
  private readonly auth = inject(AuthService);
  private readonly backup = inject(DisasterBackupService);
  private readonly logger = inject(LoggerService).category('FullRecoveryDownload');
  private readonly projectState = inject(ProjectStateService);
  private readonly toast = inject(ToastService);
  readonly exporting = signal(false);

  async export(): Promise<void> {
    if (this.exporting()) return;
    this.exporting.set(true);
    const fence = this.auth.captureAuthIdentityFence();
    try {
      const projects = this.projectState.getProjectsWithCurrentData();
      const { blob, deferredCloudUserState } = await this.backup.buildLocalBlob(projects, {
        autoBackupEnabled: false,
        autoBackupIntervalMs: 0,
      });
      if (this.auth.captureAuthIdentityFence() !== fence) {
        throw new Error('恢复包导出期间会话已变化');
      }
      const url = URL.createObjectURL(blob);
      try {
        const anchor = document.createElement('a');
        anchor.href = url;
        anchor.download = `nanoflow-full-recovery-${new Date().toISOString().slice(0, 19).replace(/:/g, '-')}.json`;
        document.body.appendChild(anchor);
        anchor.click();
        document.body.removeChild(anchor);
      } finally {
        URL.revokeObjectURL(url);
      }
      if (deferredCloudUserState) {
        this.toast.warning('完整恢复包已导出', '云端状态本次未完整读取，包内 coverage 已标明限制。');
      } else {
        this.toast.success('完整恢复包已导出', '本地队列、冲突证据与恢复材料已包含。');
      }
    } catch (error) {
      this.logger.warn('完整恢复包导出失败', String(error));
      this.toast.error('完整恢复包导出失败', '本地材料仍保留，请重试。');
      throw error;
    } finally {
      this.exporting.set(false);
    }
  }
}
