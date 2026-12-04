import { ChangeDetectionStrategy, Component, EventEmitter, Input, Output } from '@angular/core';
import { CommonModule } from '@angular/common';
import { SettingsHelpLabelComponent } from '../components/settings-help-label.component';
import { FormsModule } from '@angular/forms';
import type { DailySlotEntry } from '../../../models/parking-dock';

/** Shared real routine configuration section with parent-owned mutation. */
@Component({ selector: 'app-settings-modal-routines', standalone: true, imports: [CommonModule, FormsModule, SettingsHelpLabelComponent], changeDetection: ChangeDetectionStrategy.OnPush, styleUrls: ['./settings-section-layout.css'], templateUrl: './settings-modal-routines.component.html',
  styles: [`
    :host { display:block; min-width:0; container-type:inline-size; container-name:settings-routines; }
    @container settings-routines (max-width:380px) {
      .settings-routines-add-row .settings-routine-title { grid-column:1 / -1; }
      .settings-routines-add-row .settings-routine-count { grid-column:2; }
      .settings-routines-add-row .settings-routine-add { grid-column:3; }
      .settings-routines-actions { justify-self:end; white-space:nowrap; }
    }
  `]
})
export class SettingsModalRoutinesComponent {
  @Input() slots: readonly DailySlotEntry[] = [];
  @Input() resetHour = 0;
  @Input() newRoutineTitle = '';
  @Input() newRoutineMaxCount = 1;
  readonly routineResetHours = Array.from({ length: 24 }, (_, hour) => hour);
  @Output() readonly resetHourChange = new EventEmitter<Event>();
  @Output() readonly titleChange = new EventEmitter<string>();
  @Output() readonly maxCountChange = new EventEmitter<number>();
  @Output() readonly add = new EventEmitter<void>();
  @Output() readonly complete = new EventEmitter<string>();
  @Output() readonly toggle = new EventEmitter<{ id: string; enabled: boolean }>();
  @Output() readonly remove = new EventEmitter<string>();
  formatRoutineResetHour(hour: number): string { return `${String(hour).padStart(2, '0')}:00`; }
}