/**
 * 黑匣子文字输入组件
 * 
 * 降级方案：当浏览器不支持录音时使用
 */

import {
  Component,
  ChangeDetectionStrategy,
  signal,
  input,
  output,
} from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';

@Component({
  selector: 'app-black-box-text-input',
  standalone: true,
  imports: [CommonModule, FormsModule],
  template: `
    <div class="black-box-text-input" [class.nf-outlined-dark]="appearance() === 'obsidian'" [class.nf-outlined-warm]="appearance() === 'default'">
      <!-- 不支持录音提示 -->
      @if (showFallbackHint()) {
        <div class="mb-2 px-2 py-1.5 bg-stone-100 dark:bg-stone-700
                    rounded-lg text-xs text-stone-500 dark:text-stone-400
                    flex items-center gap-2">
          <span>📝</span>
          <span>当前浏览器不支持录音，请使用文字输入</span>
        </div>
      }

      <label
        class="nf-outlined-field nf-outlined-field--compact nf-outlined-field--multiline"
        [class.nf-outlined-field--pressed]="isPressed()"
        style="--nf-field-textarea-height: 4.75rem">
        <span class="nf-outlined-field-label">想法</span>
        <textarea
          class="nf-outlined-field-control block w-full resize-none"
          rows="2"
          [(ngModel)]="inputText"
          maxlength="10000"
          (keydown.enter)="onEnterKey($event)"
          (touchstart)="isPressed.set(true)"
          (touchend)="isPressed.set(false)"
          (touchcancel)="isPressed.set(false)"
          aria-label="输入想法"
          data-testid="black-box-text-input">
        </textarea>
      </label>

      <div class="mt-2 flex justify-end">
        <button
          class="px-3 py-1 rounded-md text-xs font-medium transition-all duration-200"
          [class]="submitBtnClass()"
          [disabled]="!inputText.trim()"
          (click)="submit()"
          aria-label="提交"
          data-testid="black-box-submit">
          保存
        </button>
      </div>
    </div>
  `,
  styles: [`
    :host {
      display: block;
    }

    .nf-outlined-dark {
      --nf-field-surface: #211e19;
      --nf-field-text: #f2eadf;
      --nf-field-muted: #bcad96;
      --nf-field-border: #786a53;
      --nf-field-hover: #a7977e;
      --nf-field-focus: #e1b568;
      --nf-field-error: #f2b8b5;
      --nf-field-disabled: #2b2721;
    }

    .nf-outlined-warm {
      --nf-field-surface: #fff8e8;
      --nf-field-text: #3e3527;
      --nf-field-muted: #7d6b52;
      --nf-field-border: #a78147;
      --nf-field-hover: #a78147;
      --nf-field-focus: #b86b16;
      --nf-field-error: #b3261e;
      --nf-field-disabled: #f1e5cd;
    }

    .nf-outlined-field--pressed {
      border-color: var(--nf-field-focus);
    }
  `],
  changeDetection: ChangeDetectionStrategy.OnPush
})
export class BlackBoxTextInputComponent {
  inputText = '';
  readonly showFallbackHint = input(true);
  readonly appearance = input<'default' | 'obsidian'>('default');
  isPressed = signal(false);

  readonly submitted = output<string>();
  
  /**
   * 处理 Enter 键
   */
  onEnterKey(event: KeyboardEvent): void {
    if (event.isComposing || event.keyCode === 229 || event.repeat) {
      return;
    }

    if (event.ctrlKey || event.metaKey) {
      event.preventDefault();
      this.submit();
    }
  }
  
  /**
   * 提交文字
   */
  submit(): void {
    const text = this.inputText.trim();
    if (text) {
      this.submitted.emit(text);
      this.inputText = '';
    }
  }


  submitBtnClass(): string {
    const hasContent = !!this.inputText.trim();
    
    if (this.appearance() === 'obsidian') {
      if (hasContent) {
        return `bg-amber-500/5 text-amber-500/20 border-stone-700/30
                hover:bg-amber-500 hover:text-white hover:border-amber-500 hover:opacity-100
                active:scale-95 cursor-pointer`;
      }
      return 'bg-transparent text-stone-600/10 border-transparent cursor-not-allowed';
    }

    // Default appearance
    if (hasContent) {
      return `bg-amber-500/5 text-amber-600/30 border-amber-200/30
              dark:text-amber-400/20 dark:border-stone-600/30
              hover:bg-amber-500 hover:text-white hover:border-amber-500 hover:opacity-100
              active:scale-95 cursor-pointer`;
    }
    return 'bg-transparent text-stone-400/10 dark:text-stone-500/10 border-transparent cursor-not-allowed';
  }
}
