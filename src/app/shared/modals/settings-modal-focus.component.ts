import { ChangeDetectionStrategy, Component, EventEmitter, Input, Output } from '@angular/core';
import { CommonModule } from '@angular/common';
import { SettingsHelpLabelComponent } from '../components/settings-help-label.component';
import { DEFAULT_FOCUS_PREFERENCES, FocusPreferences } from '../../../models/focus';

/** Shared real settings section: presentation and events only. */
@Component({ selector: 'app-settings-modal-focus', standalone: true, imports: [CommonModule, SettingsHelpLabelComponent], changeDetection: ChangeDetectionStrategy.OnPush, styleUrls: ['./settings-section-layout.css'], templateUrl: './settings-modal-focus.component.html' })
export class SettingsModalFocusComponent {
  @Input() preferences: FocusPreferences = { ...DEFAULT_FOCUS_PREFERENCES };
  @Input() restReminderHighLoadOptions: readonly number[] = [45, 60, 75, 90, 120, 150, 180];
  @Input() restReminderLowLoadOptions: readonly number[] = [10, 15, 20, 30, 45, 60, 90];
  @Input() isDev = false;
  @Output() readonly gateToggle = new EventEmitter<void>();
  @Output() readonly blackBoxToggle = new EventEmitter<void>();
  @Output() readonly strataToggle = new EventEmitter<void>();
  @Output() readonly highReminderChange = new EventEmitter<Event>();
  @Output() readonly lowReminderChange = new EventEmitter<Event>();
  @Output() readonly devGate = new EventEmitter<void>();
  formatReminderMinutes(minutes: number): string { return minutes >= 60 && minutes % 60 === 0 ? `${minutes / 60} 小时` : `${minutes} 分钟`; }
}