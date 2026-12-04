import { ChangeDetectionStrategy, Component, EventEmitter, Input, Output } from '@angular/core';
import { CommonModule } from '@angular/common';
import { SettingsHelpLabelComponent } from '../components/settings-help-label.component';
import type { LocalBackupRestorePreview } from './settings-modal/local-backup-ui.service';
export type SettingsBackupAction = 'setup' | 'revoke' | 'resume' | 'toggle' | 'backup' | 'restore' | 'cancel' | 'preview' | 'back' | 'confirm';
@Component({ selector: 'app-settings-modal-backup', standalone: true, imports: [CommonModule, SettingsHelpLabelComponent], changeDetection: ChangeDetectionStrategy.OnPush, styleUrls: ['./settings-section-layout.css'], templateUrl: './settings-modal-backup.component.html' })
export class SettingsModalBackupComponent {
  @Input() available = false;
  @Input() authorized = false;
  @Input() hasHandle = false;
  @Input() directoryName: string | null = null;
  @Input() needsResume = false;
  @Input() autoEnabled = false;
  @Input() backingUp = false;
  @Input() intervalLabel = '';
  @Input() lastBackupTime = '';
  @Input() restoreStep: 'idle' | 'list' | 'loading' | 'preview' | 'restoring' | 'done' | 'error' = 'idle';
  @Input() files: readonly { name: string; timestamp: number; size: number }[] = [];
  @Input() selectedIndex = -1;
  @Input() preview: LocalBackupRestorePreview | null = null;
  @Input() result = '';
  @Input() error = '';
  @Output() readonly action = new EventEmitter<SettingsBackupAction>();
  @Output() readonly selectFile = new EventEmitter<number>();
  formatBackupDate(timestamp: number): string { return new Date(timestamp).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }); }
  formatBackupSize(bytes: number): string { return bytes >= 1048576 ? `${(bytes / 1048576).toFixed(1)} MB` : `${Math.round(bytes / 1024)} KB`; }
}
