import {
  AfterViewInit,
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  EventEmitter,
  Output,
  ViewChild,
  computed,
  signal,
} from '@angular/core';
import { CommonModule } from '@angular/common';
import { UI_FEEDBACK_DELAY } from '../../../config/timeout.config';

@Component({
  selector: 'app-new-project-modal',
  standalone: true,
  imports: [CommonModule],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="fixed inset-0 bg-black/30 z-50 flex items-center justify-center backdrop-blur-sm animate-fade-in p-4" (click)="close.emit()">
      <div data-testid="new-project-modal" class="bg-white dark:bg-stone-900 rounded-xl shadow-2xl w-full max-w-md p-6 animate-scale-in" (click)="$event.stopPropagation()">
        <h2 class="text-xl font-bold mb-6 text-stone-800 dark:text-stone-200">新建项目</h2>
        <form class="grid gap-6" (submit)="onSubmit($event)">
          <label class="nf-outlined-field">
          <span class="nf-outlined-field-label">项目名称</span>
          <input
            #projName
            data-testid="project-name-input"
            aria-label="项目名称"
            class="nf-outlined-field-control"
            maxlength="50"
            spellcheck="false"
            [value]="projectName()"
            (input)="onNameInput($event)">
          </label>
          <label class="nf-outlined-field nf-outlined-field--multiline" style="--nf-field-textarea-height: 7rem">
          <span class="nf-outlined-field-label">项目描述（可选）</span>
          <textarea
            #projDesc
            aria-label="项目描述（可选）"
            class="nf-outlined-field-control resize-none"
            maxlength="500"
            spellcheck="false"
            [value]="projectDescription()"
            (input)="onDescriptionInput($event)"></textarea>
          </label>
          <div class="flex justify-end gap-2">
            <button
              type="button"
              (click)="close.emit()"
              class="min-h-11 px-5 py-2 text-stone-600 dark:text-stone-400 hover:bg-stone-100 dark:hover:bg-stone-700 rounded-full transition-colors">
              取消
            </button>
            <button
              type="submit"
              data-testid="create-project-confirm"
              [disabled]="!canSubmit()"
              class="min-h-11 px-6 py-2 bg-indigo-600 text-white rounded-full hover:bg-indigo-700 transition-colors disabled:opacity-50 disabled:cursor-not-allowed">
              创建
            </button>
          </div>
        </form>
      </div>
    </div>
  `
})
export class NewProjectModalComponent implements AfterViewInit {
  @ViewChild('projName') projNameInput!: ElementRef<HTMLInputElement>;
  
  @Output() close = new EventEmitter<void>();
  @Output() confirm = new EventEmitter<{ name: string; description: string }>();

  readonly projectName = signal('');
  readonly projectDescription = signal('');
  readonly canSubmit = computed(() => this.projectName().trim().length > 0);
  
  ngAfterViewInit() {
    // 自动聚焦到名称输入框（DOM 稳定后再聚焦，避免抢占）
    setTimeout(() => this.projNameInput?.nativeElement?.focus(), UI_FEEDBACK_DELAY.INITIAL_FOCUS);
  }

  onNameInput(event: Event): void {
    this.projectName.set((event.target as HTMLInputElement | null)?.value ?? '');
  }

  onDescriptionInput(event: Event): void {
    this.projectDescription.set((event.target as HTMLTextAreaElement | null)?.value ?? '');
  }

  onSubmit(event: Event): void {
    event.preventDefault();
    this.onConfirm();
  }

  onConfirm(): void {
    const name = this.projectName().trim();
    if (!name) return;

    this.confirm.emit({
      name,
      description: this.projectDescription().trim(),
    });
  }
}
