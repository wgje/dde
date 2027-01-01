import {
  ChangeDetectionStrategy,
  Component,
  EventEmitter,
  Input,
  Output,
} from '@angular/core';
import { FormsModule } from '@angular/forms';

import type { CognitiveLoad, DockLane } from '../../../../models/parking-dock';

@Component({
  selector: 'app-dock-inline-task-form',
  standalone: true,
  imports: [FormsModule],
  changeDetection: ChangeDetectionStrategy.OnPush,
  styles: [`
    :host {
      display: block;
      --nf-field-surface: #131724;
      --nf-field-text: #e4e7f1;
      --nf-field-muted: #a7afc2;
      --nf-field-border: #6e7892;
      --nf-field-hover: #8791ad;
      --nf-field-focus: #8190ff;
      --nf-field-error: #f2b8b5;
      --nf-field-disabled: #1a1f2d;
    }

    .new-task-form {
      display: flex;
      width: 100%;
      max-width: 40rem;
      min-width: 0;
      flex-direction: column;
      gap: 1rem;
      padding: 0.5rem;
      container-name: dock-task-form;
      container-type: inline-size;
      animation: slideDown var(--pk-panel-enter) var(--pk-ease-enter);
    }

    .dock-task-title-field input { font-weight: 600; }
    .dock-task-parameters {
      display: grid;
      gap: 1rem;
      grid-template-columns: minmax(0,1fr);
    }
    .new-task-form .dock-task-details { grid-template-columns: repeat(2, minmax(0,1fr)); }
    @container dock-task-form (min-width: 32rem) {
      .dock-task-parameters { grid-template-columns: 1.2fr 1fr; }
    }
    .new-task-form .dock-task-detail-field { width: 100%; }
    .dock-task-parameters > .dock-task-select-row, .dock-task-parameters > .dock-task-details { gap: .75rem; }
    .new-task-form .dock-task-select-field > select.nf-outlined-field-control { padding-right: .25rem !important; }
    .dock-task-title-field {
      --nf-field-min-height: 2.5rem;
      --nf-field-padding: .5rem .75rem;
      width: 100%;
    }

    .dock-task-select-row {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 1rem;
      width: 100%;
    }

    .dock-task-select-field {
      min-width: 0;
    }

    .dock-task-select-field > select.nf-outlined-field-control {
      padding-right: 2rem !important;
      appearance: auto;
      cursor: pointer;
    }

    .dock-task-details {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 1rem;
      align-items: end;
    }

    .dock-task-detail-field {
      grid-column: 1 / -1;
      min-width: 0;
    }

    .dock-number-field {
      min-width: 0;
    }

    .dock-number-field > .dock-number-input {
      padding-right: 2.75rem !important;
      appearance: textfield;
      font-variant-numeric: tabular-nums;
    }

    .dock-number-input::-webkit-inner-spin-button,
    .dock-number-input::-webkit-outer-spin-button {
      margin: 0;
      -webkit-appearance: none;
    }

    .dock-number-unit {
      position: absolute;
      top: 50%;
      right: 0.75rem;
      transform: translateY(-50%);
      color: var(--nf-field-muted);
      font-size: 0.75rem;
      line-height: 1;
      pointer-events: none;
    }

    .dock-number-field:focus-within .dock-number-unit {
      color: var(--nf-field-focus);
    }

    .dock-task-footer {
      display: flex;
      justify-content: flex-end;
    }

    .dock-create-button {
      display: inline-flex;
      min-height: 2.5rem;
      align-items: center;
      justify-content: center;
      padding: 0 1.125rem;
      border: 0;
      border-radius: 999px;
      background: #6877ed;
      color: #ffffff;
      font-size: 0.75rem;
      font-weight: 600;
      line-height: 1;
      box-shadow: 0 8px 24px rgba(104, 119, 237, 0.24);
      cursor: pointer;
      transition: background-color 140ms ease, transform 140ms ease, opacity 140ms ease;
    }

    .dock-create-button:hover:not(:disabled) {
      background: #7887f7;
      transform: translateY(-1px);
    }

    .dock-create-button:active:not(:disabled) {
      transform: translateY(0);
    }

    .dock-create-button:disabled {
      opacity: 0.42;
      cursor: not-allowed;
      box-shadow: none;
    }

    @container dock-task-form (width < 18rem) {
      .dock-task-parameters .dock-task-select-row { grid-template-columns: minmax(0, 1fr); }
      .dock-task-parameters .dock-task-details { gap: .5rem; }
    }
    @media (prefers-reduced-motion: reduce) {
      .new-task-form { animation: none; }
    }

    @keyframes slideDown {
      0% { opacity: 0; transform: translateY(-6px) scale(0.995); }
      50% { opacity: 0.6; transform: translateY(-1px) scale(0.999); }
      100% { opacity: 1; transform: translateY(0) scale(1); }
    }

    @media (pointer: coarse) {
      .dock-create-button {
        min-height: 2.75rem;
      }
    }

    @media (prefers-reduced-motion: reduce) {
      .new-task-form,
      .dock-create-button {
        animation: none;
        transition: none;
      }
    }
  `],
  template: `
    <div class="new-task-form" data-testid="dock-v3-new-task-form">
      <label class="nf-outlined-field dock-task-title-field">
        <span class="nf-outlined-field-label">任务名称</span>
        <input
          type="text"
          data-testid="dock-v3-task-title-input"
          [ngModel]="taskTitle"
          (ngModelChange)="taskTitleChange.emit($event)"
          (keydown.enter)="submitFromTitle($event)"
          class="nf-outlined-field-control dock-task-title-input"
          aria-label="任务名称" />
      </label>

      <label class="nf-outlined-field nf-outlined-field--compact dock-task-detail-field">
        <span class="nf-outlined-field-label">任务详情（可选）</span>
        <input
          type="text"
          data-testid="dock-v3-task-detail-input"
          [ngModel]="taskDetail"
          (ngModelChange)="taskDetailChange.emit($event)"
          class="nf-outlined-field-control"
          aria-label="任务详情（可选）" />
      </label>

      <div class="dock-task-parameters">
        <div class="dock-task-select-row">
          <label class="nf-outlined-field nf-outlined-field--compact dock-task-select-field">
            <span class="nf-outlined-field-label">分区</span>
            <select
              data-testid="dock-v3-task-lane-select"
              [ngModel]="taskLane"
              (ngModelChange)="taskLaneChange.emit($event)"
              class="nf-outlined-field-control"
              aria-label="任务分区">
              <option value="backup">备选区</option>
              <option value="combo-select">组合选择区</option>
            </select>
          </label>

          <label class="nf-outlined-field nf-outlined-field--compact dock-task-select-field">
            <span class="nf-outlined-field-label">负荷</span>
            <select
              data-testid="dock-v3-task-load-select"
              [ngModel]="taskLoad"
              (ngModelChange)="taskLoadChange.emit($event)"
              class="nf-outlined-field-control"
              aria-label="认知负荷">
              <option value="low">低负荷</option>
              <option value="high">高负荷</option>
            </select>
          </label>
        </div>

        <div class="dock-task-details">
          <label class="nf-outlined-field nf-outlined-field--compact dock-number-field">
            <span class="nf-outlined-field-label">预计</span>
            <input
              type="number" inputmode="numeric"
              data-testid="dock-v3-expected-input"
              [ngModel]="expectedMinutes"
              (ngModelChange)="expectedMinutesChange.emit($event)"
              min="1"
              class="nf-outlined-field-control dock-number-input"
              aria-label="预计分钟" />
            <span class="dock-number-unit" aria-hidden="true">分钟</span>
          </label>

          <label class="nf-outlined-field nf-outlined-field--compact dock-number-field">
            <span class="nf-outlined-field-label">等待</span>
            <input
              type="number" inputmode="numeric"
              data-testid="dock-v3-wait-input"
              [ngModel]="waitMinutes"
              (ngModelChange)="waitMinutesChange.emit($event)"
              min="1"
              class="nf-outlined-field-control dock-number-input"
              aria-label="等待分钟" />
            <span class="dock-number-unit" aria-hidden="true">分钟</span>
          </label>

        </div>
      </div>

      <div class="dock-task-footer">
        <button
          type="button"
          (click)="createTask.emit()"
          [disabled]="createPending || !taskTitle.trim() || !createEnabled"
          class="dock-create-button"
          data-testid="dock-v3-create-submit">
          添加到停泊坞
        </button>
      </div>
    </div>
  `,
})
export class DockInlineTaskFormComponent {
  submitFromTitle(event: KeyboardEvent): void {
    if (event.isComposing || event.keyCode === 229 || event.repeat || this.createPending ||
        !this.createEnabled || !this.taskTitle.trim()) return;
    event.preventDefault();
    this.createTask.emit();
  }

  @Input() taskTitle = '';
  @Input() taskLane: DockLane = 'backup';
  @Input() taskLoad: CognitiveLoad = 'low';
  @Input() expectedMinutes: string | number = '';
  @Input() waitMinutes: string | number = '';
  @Input() taskDetail = '';
  @Input() createPending = false;
  @Input() createEnabled = true;

  @Output() readonly taskTitleChange = new EventEmitter<string>();
  @Output() readonly taskLaneChange = new EventEmitter<DockLane>();
  @Output() readonly taskLoadChange = new EventEmitter<CognitiveLoad>();
  @Output() readonly expectedMinutesChange = new EventEmitter<string | number>();
  @Output() readonly waitMinutesChange = new EventEmitter<string | number>();
  @Output() readonly taskDetailChange = new EventEmitter<string>();
  @Output() readonly createTask = new EventEmitter<void>();
}
