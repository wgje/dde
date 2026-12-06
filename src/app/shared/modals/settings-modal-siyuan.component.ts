import { ChangeDetectionStrategy, Component, EventEmitter, Input, Output } from '@angular/core';
import { CommonModule } from '@angular/common';
import { SettingsHelpLabelComponent } from '../components/settings-help-label.component';
export type SettingsSiyuanAction = 'save' | 'test' | 'clear' | 'forget';
@Component({ selector: 'app-settings-modal-siyuan', standalone: true, imports: [CommonModule, SettingsHelpLabelComponent], changeDetection: ChangeDetectionStrategy.OnPush, styleUrls: ['./settings-section-layout.css'], templateUrl: './settings-modal-siyuan.component.html' })
export class SettingsModalSiyuanComponent {
  @Input() runtimeMode = 'extension-relay';
  @Input() baseUrl = '';
  @Input() tokenMask = '';
  @Input() tokenLabel = '连接令牌';
  @Input() tokenPlaceholder = '';
  @Input() defaultSiyuanBaseUrl = '';
  @Input() extensionStatusClass = '';
  @Input() extensionStatusMessage = '';
  @Input() saving = false;
  @Input() extensionSupported = false;
  @Input() connectionStatus = '';
  @Output() readonly runtimeModeChange = new EventEmitter<Event>();
  @Output() readonly baseUrlChange = new EventEmitter<Event>();
  @Output() readonly tokenChange = new EventEmitter<Event>();
  @Output() readonly submit = new EventEmitter<Event>();
  @Output() readonly action = new EventEmitter<SettingsSiyuanAction>();
}
