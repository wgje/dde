import { ChangeDetectionStrategy, Component, EventEmitter, Input, Output } from '@angular/core';
import { CommonModule } from '@angular/common';
import { SettingsHelpLabelComponent } from '../components/settings-help-label.component';
import type { LocalBackupRestorePreview } from './settings-modal/local-backup-ui.service';
export type SettingsTransferAction = 'auto-resolve' | 'export' | 'import' | 'safety-export' | 'device-local-original-export' | 'safety-restore' | 'attachment-export' | 'attachment-import' | 'cancel-restore' | 'confirm-restore';
@Component({ selector: 'app-settings-modal-transfer', standalone: true, imports: [CommonModule, SettingsHelpLabelComponent], changeDetection: ChangeDetectionStrategy.OnPush, styleUrls: ['./settings-section-layout.css'], templateUrl: './settings-modal-transfer.component.html',
  styles: [`
    :host { display:block; min-width:0; container-type:inline-size; container-name:settings-transfer; }
    .settings-transfer-actions {
      display:grid;
      width:196px;
      grid-template-columns:repeat(2,max-content);
      align-items:center;
      justify-content:space-between;
      gap:8px;
    }
    @container settings-transfer (max-width:380px) {
      .settings-transfer-row { grid-template-columns:minmax(0,1fr) auto; }
      .settings-transfer-actions { justify-self:end; width:auto; white-space:nowrap; }
    }
  `]
})
export class SettingsModalTransferComponent {
  @Input() autoResolve = true;
  @Input() exporting = false;
  @Input() importing = false;
  @Input() attachmentExporting = false;
  @Input() attachmentImporting = false;
  @Input() attachmentStatus = '';
  @Input() safetyExporting = false;
  @Input() deviceLocalOriginalExporting = false;
  @Input() restoring = false;
  @Input() restoreStep: 'idle' | 'list' | 'loading' | 'preview' | 'restoring' | 'done' | 'error' = 'idle';
  @Input() restorePreview: LocalBackupRestorePreview | null = null;
  @Input() restoreResult = '';
  @Input() restoreError = '';
  @Input() backupAvailable = false;
  @Input() hasSavedHandle = false;
  @Output() readonly action = new EventEmitter<SettingsTransferAction>();
}