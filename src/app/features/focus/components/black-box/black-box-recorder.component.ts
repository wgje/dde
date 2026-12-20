/**
 * 黑匣子录音按钮组件
 * 
 * 长按录音区域交互：
 * - 在区域内长按开始录音
 * - 手指/鼠标超出区域则取消本次录音
 * - 录音完成后显示可编辑的转录文本
 * - 用户可确认保存或取消（取消不存入黑匣子）
 */

import {
  Component,
  ChangeDetectionStrategy,
  inject,
  signal,
  input,
  output,
  OnDestroy,
  ElementRef,
  viewChild,
  ViewChild,
} from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { SpeechToTextService } from '../../../../../services/speech-to-text.service';
import { LoggerService } from '../../../../../services/logger.service';

@Component({
  selector: 'app-black-box-recorder',
  standalone: true,
  imports: [CommonModule, FormsModule],
  template: `
    <div class="black-box-recorder">
      <!-- 转写结果编辑区 -->
      @if (transcription()) {
        <div class="mb-2 animate-fade-in" [class.nf-outlined-dark]="appearance() === 'obsidian'" [class.nf-outlined-warm]="appearance() === 'default'">
          <label class="nf-outlined-field nf-outlined-field--compact nf-outlined-field--multiline" style="--nf-field-textarea-height: 5rem">
            <span class="nf-outlined-field-label">转写内容</span>
            <textarea
              class="nf-outlined-field-control w-full resize-none leading-relaxed"
              rows="3"
              [(ngModel)]="editableText"
              aria-label="转写内容"
              data-testid="transcription-editor">
            </textarea>
          </label>
          <div class="mt-2 flex items-center justify-end gap-2">
            <button
              class="px-3 py-1 rounded-md text-[10px] transition-colors"
              [class]="cancelBtnClass()"
              (click)="cancelTranscription()"
              data-testid="transcription-cancel">
              取消
            </button>
            <button
              class="px-3 py-1 rounded-md text-[10px] transition-colors"
              [class]="confirmBtnClass()"
              (click)="confirmTranscription()"
              data-testid="transcription-confirm">
              保存
            </button>
          </div>
        </div>
      }

      <!-- 录音区域 - 长按开始，超出取消 -->
      <div
        #recordZone
        class="record-zone w-full px-4 py-5 rounded-xl transition-all duration-200
               flex items-center justify-center gap-2 text-sm font-medium
               select-none touch-none cursor-pointer
               border-2 border-solid border-transparent
               hover:border-dashed hover:border-amber-300/50
               dark:hover:border-stone-500/50"
        [class]="getButtonClass()"
        [class.pointer-events-none]="voiceService.isTranscribing()"
        role="button"
        tabindex="0"
        [attr.aria-disabled]="isRecordZoneDisabled()"
        (mousedown)="onZoneMouseDown($event)"
        (touchstart)="onZoneTouchStart($event)"
        (keydown.space)="onKeyStart($event)"
        (keyup.space)="onKeyStop()"
        (keydown.enter)="onKeyStart($event)"
        (keyup.enter)="onKeyStop()"
        [attr.aria-pressed]="voiceService.isRecording()"
        [attr.aria-label]="getAriaLabel()"
        data-testid="black-box-recorder">
        
        @if (voiceService.isTranscribing()) {
          <span class="w-4 h-4 border-2 border-stone-400 border-t-transparent 
                       rounded-full animate-spin"></span>
          <span>转写中...</span>
        } @else if (voiceService.isRecording()) {
          <span class="recording-dot w-3 h-3 rounded-full bg-white"></span>
          <span>录音中...</span>
          <span class="text-white/70 text-xs font-mono ml-1">
            {{ formatDuration(voiceService.recordingDurationSec()) }}
          </span>
          @if (isOutOfZone()) {
            <span class="text-white/50 text-[10px] ml-1">松开取消</span>
          }
        } @else {
          <span class="text-lg">🎤</span>
          <span>长按开始录音</span>
        }
      </div>
      
      <!-- 提示文字 -->
      @if (!voiceService.isRecording() && !voiceService.isTranscribing() && !transcription()) {
        <p class="mt-1.5 text-center text-[10px] text-stone-400 dark:text-stone-500">
          长按说话，松开自动转写 · 超出区域则取消
        </p>
      }
    </div>
  `,
  styles: [`
    .record-zone {
      user-select: none;
      -webkit-user-select: none;
      -webkit-touch-callout: none;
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
    
    .record-zone.recording {
      animation: recording-pulse 1.5s ease-in-out infinite;
    }
    
    .record-zone.out-of-zone {
      animation: none;
      opacity: 0.6;
    }
    
    @keyframes recording-pulse {
      0%, 100% {
        box-shadow: 0 0 0 0 rgba(239, 68, 68, 0.4);
      }
      50% {
        box-shadow: 0 0 0 12px rgba(239, 68, 68, 0);
      }
    }
    
    .recording-dot {
      animation: recording-blink 0.8s ease-in-out infinite;
    }
    
    @keyframes recording-blink {
      0%, 100% { opacity: 1; }
      50% { opacity: 0.5; }
    }
    
    .animate-fade-in {
      animation: fade-in var(--pk-panel-enter) var(--pk-ease-enter);
    }
    
    @keyframes fade-in {
      from { opacity: 0; transform: translateY(-5px); }
      to { opacity: 1; transform: translateY(0); }
    }
  `],
  changeDetection: ChangeDetectionStrategy.OnPush
})
export class BlackBoxRecorderComponent implements OnDestroy {
  voiceService = inject(SpeechToTextService);
  private readonly logger = inject(LoggerService);
  appearance = input<'default' | 'obsidian'>('default');
  /**
   * @deprecated Use the (transcribed) output event instead.
   * This callback input is an anti-pattern. Callers should migrate to:
   *   <app-black-box-recorder (transcribed)="onTranscribed($event)" />
   * Retained temporarily for workspace-shell.component.ts compatibility.
   */
  onTranscribed = input<((text: string) => void) | null>(null);
  
  /** 原始转录文本（非空时显示编辑区） */
  transcription = signal('');
  /** 用户可编辑的文本 */
  editableText = '';
  /** 鼠标/手指是否已超出录音区域 */
  isOutOfZone = signal(false);

  /** 全局事件清理函数集合 */
  private globalCleanups: (() => void)[] = [];
  private readonly recordingOwnerToken = Symbol('BlackBoxRecorderComponent');
  private isPressActive = false;
  private startPending = false;
  private ownsRecording = false;
  private startRequestId = 0;
  private stopRequestId = 0;
  private stopTranscribeInFlight = false;
  
  readonly recordZone = viewChild<ElementRef<HTMLElement>>('recordZone');
  @ViewChild('recordZone', { static: true })
  private primaryFocusZone!: ElementRef<HTMLElement>;
  
  transcribed = output<string>();

  ngOnDestroy(): void {
    this.removeGlobalListeners();
    this.isPressActive = false;
    const shouldCancelRecording = this.startPending || this.ownsRecording;
    this.startRequestId += 1;
    this.startPending = false;
    this.ownsRecording = false;
    this.stopRequestId += 1;
    this.stopTranscribeInFlight = false;
    if (shouldCancelRecording) {
      this.voiceService.cancelRecording(this.recordingOwnerToken);
    }
  }

  // ===============================================
  // 公共 API
  // ===============================================

  focusPrimaryAction(): boolean {
    const zone = this.primaryFocusZone.nativeElement;
    zone.focus();
    return document.activeElement === zone;
  }

  isRecordZoneDisabled(): boolean {
    return this.startPending
      || this.voiceService.isTranscribing()
      || Boolean(this.transcription());
  }

  /**
   * 格式化录音时长为 mm:ss 格式
   */
  formatDuration(seconds: number): string {
    const m = Math.floor(seconds / 60);
    const s = seconds % 60;
    return `${m}:${s.toString().padStart(2, '0')}`;
  }

  /**
   * 确认保存转录内容
   */
  confirmTranscription(): void {
    const text = this.editableText.trim();
    if (text) {
      this.transcribed.emit(text);
      this.onTranscribed()?.(text);
    }
    this.clearTranscription();
  }

  /**
   * 取消转录内容（不存入黑匣子）
   */
  cancelTranscription(): void {
    this.logger.debug('BlackBoxRecorder', 'Transcription cancelled by user');
    this.clearTranscription();
  }

  // ===============================================
  // 鼠标事件处理（桌面端）
  // ===============================================

  /**
   * 录音区域鼠标按下 - 开始录音
   */
  onZoneMouseDown(event: MouseEvent): void {
    event.preventDefault();
    // 阻止冒泡到父层（如手机抽屉 mobile-black-box-drawer、专注面板）的 swipe
    // 手势检测，避免按住录音后释放时被误判为“左右滑动切换视图”。
    event.stopPropagation();
    if (this.isStartBlocked()) return;
    
    this.isPressActive = true;
    void this.startRecording();
    
    // 绑定全局 mousemove 和 mouseup
    const onMouseMove = (e: MouseEvent) => this.checkMouseInZone(e.clientX, e.clientY);
    const onMouseUp = () => {
      this.isPressActive = false;
      this.stopOrCancel();
    };
    
    document.addEventListener('mousemove', onMouseMove);
    document.addEventListener('mouseup', onMouseUp);
    
    this.globalCleanups.push(
      () => document.removeEventListener('mousemove', onMouseMove),
      () => document.removeEventListener('mouseup', onMouseUp)
    );
  }

  // ===============================================
  // 触摸事件处理（移动端）
  // ===============================================

  /**
   * 录音区域触摸开始 - 开始录音
   */
  onZoneTouchStart(event: TouchEvent): void {
    event.preventDefault();
    // 阻止冒泡到父层抽屉的左右滑动检测器：按住录音期间手指如果有任何水平
    // 位移，释放时 mobile-black-box-drawer.onSwipeTouchEnd 会误认为一次滑动手势并发出
    // swipeToSwitch，造成「录音与手势冲突」。这里提前截断传播，使父层根本不会启动
    // swipeState，从根源上隔离这两种手势。
    event.stopPropagation();
    if (this.isStartBlocked()) return;
    
    this.isPressActive = true;
    void this.startRecording();
    
    // 绑定全局 touchmove 和 touchend/touchcancel
    const onTouchMove = (e: TouchEvent) => {
      if (e.touches.length > 0) {
        this.checkMouseInZone(e.touches[0].clientX, e.touches[0].clientY);
      }
    };
    const onTouchEnd = () => {
      this.isPressActive = false;
      this.stopOrCancel();
    };
    
    document.addEventListener('touchmove', onTouchMove, { passive: true });
    document.addEventListener('touchend', onTouchEnd);
    document.addEventListener('touchcancel', onTouchEnd);
    
    this.globalCleanups.push(
      () => document.removeEventListener('touchmove', onTouchMove),
      () => document.removeEventListener('touchend', onTouchEnd),
      () => document.removeEventListener('touchcancel', onTouchEnd)
    );
  }

  // ===============================================
  // 键盘事件处理
  // ===============================================

  onKeyStart(event: Event): void {
    event.preventDefault();
    if (this.isStartBlocked()) return;
    if ((event as KeyboardEvent).repeat) return;
    this.isPressActive = true;
    void this.startRecording();
  }

  onKeyStop(): void {
    this.isPressActive = false;
    this.isOutOfZone.set(false);
    this.stopOrCancel();
  }

  // ===============================================
  // 样式方法
  // ===============================================

  getButtonClass(): string {
    if (this.voiceService.isTranscribing()) {
      if (this.appearance() === 'obsidian') {
        return 'bg-stone-700 text-stone-300 cursor-wait';
      }
      return 'bg-stone-200 dark:bg-stone-600 text-stone-500 dark:text-stone-300 cursor-wait';
    }
    if (this.voiceService.isRecording()) {
      const base = 'bg-red-500 text-white shadow-lg shadow-red-500/30 scale-[0.98] border-2 border-dashed border-red-400';
      return this.isOutOfZone() ? `${base} out-of-zone` : `recording ${base}`;
    }
    if (this.appearance() === 'obsidian') {
      return `bg-stone-800 text-amber-300 border border-stone-600/70
              hover:bg-stone-700 active:scale-[0.98]`;
    }
    return `bg-amber-100/80 dark:bg-stone-700/80 
            text-amber-700 dark:text-amber-300 
            hover:bg-amber-200 dark:hover:bg-stone-600 
            active:scale-[0.98]`;
  }

  cancelBtnClass(): string {
    if (this.appearance() === 'obsidian') {
      return 'bg-stone-700 text-stone-300 hover:bg-stone-600';
    }
    return 'bg-stone-200 dark:bg-stone-600 text-stone-600 dark:text-stone-300 hover:bg-stone-300 dark:hover:bg-stone-500';
  }

  confirmBtnClass(): string {
    if (this.appearance() === 'obsidian') {
      return 'bg-amber-600 text-white hover:bg-amber-500';
    }
    return 'bg-amber-500 text-white hover:bg-amber-600';
  }

  getAriaLabel(): string {
    if (this.voiceService.isTranscribing()) return '正在转写';
    if (this.voiceService.isRecording()) return '松开停止录音';
    return '长按开始录音';
  }

  // ===============================================
  // 内部方法
  // ===============================================

  /**
   * 开始录音
   * 【根因修复 2026-04-20】时长状态已上提至 SpeechToTextService.recordingDurationSec，
   * 本组件不再维护本地 setInterval，避免多实例（侧栏 + 移动抽屉）因各自 timer 未启动
   * 导致「录音中... 0:00」卡死。
   */
  private async startRecording(): Promise<void> {
    this.stopRequestId += 1;
    this.stopTranscribeInFlight = false;
    this.transcription.set('');
    this.editableText = '';
    this.isOutOfZone.set(false);

    const requestId = ++this.startRequestId;
    this.startPending = true;
    let started: boolean;
    try {
      started = await this.voiceService.startRecording(this.recordingOwnerToken);
    } catch (error) {
      if (requestId === this.startRequestId) this.startPending = false;
      this.logger.error('BlackBoxRecorder', 'Failed to start recording', error);
      return;
    }

    if (requestId !== this.startRequestId) {
      if (started) {
        this.voiceService.cancelRecording(this.recordingOwnerToken);
      }
      return;
    }

    this.startPending = false;
    this.ownsRecording = started;
    this.cancelRecordingIfPressEnded();
  }

  private isStartBlocked(): boolean {
    return this.isRecordZoneDisabled()
      || this.voiceService.isRecording();
  }

  private cancelRecordingIfPressEnded(): void {
    if (!this.isPressActive && this.ownsRecording) {
      this.ownsRecording = false;
      this.voiceService.cancelRecording(this.recordingOwnerToken);
      this.isOutOfZone.set(false);
    }
  }

  /**
   * 检测鼠标/手指是否在录音区域内
   */
  private checkMouseInZone(clientX: number, clientY: number): void {
    if (!this.voiceService.isRecording()) return;
    
    const zone = this.recordZone()?.nativeElement;
    if (!zone) return;
    
    const rect = zone.getBoundingClientRect();
    // 留 20px 容差，避免边缘误取消
    const tolerance = 20;
    const inZone = clientX >= rect.left - tolerance &&
                   clientX <= rect.right + tolerance &&
                   clientY >= rect.top - tolerance &&
                   clientY <= rect.bottom + tolerance;
    
    this.isOutOfZone.set(!inZone);
  }

  /**
   * 松开时根据是否在区域内决定保存或取消
   */
  private stopOrCancel(): void {
    this.removeGlobalListeners();
    this.isPressActive = false;
    const startWasPending = this.startPending;
    const ownedRecording = this.ownsRecording;
    this.startPending = false;
    this.ownsRecording = false;
    this.startRequestId += 1;

    if (!startWasPending && !ownedRecording) return;
    if (startWasPending || !this.voiceService.isRecording()) {
      this.voiceService.cancelRecording(this.recordingOwnerToken);
      this.isOutOfZone.set(false);
      return;
    }
    
    if (this.isOutOfZone()) {
      // 超出区域 → 取消录音
      this.voiceService.cancelRecording(this.recordingOwnerToken);
      this.isOutOfZone.set(false);
      this.logger.debug('BlackBoxRecorder', 'Recording cancelled: pointer left zone');
    } else {
      // 在区域内 → 正常停止并转写
      this.doStopAndTranscribe();
    }
  }

  /**
   * 停止录音并进行转写
   */
  private async doStopAndTranscribe(): Promise<void> {
    if (this.stopTranscribeInFlight) {
      return;
    }

    this.removeGlobalListeners();
    const requestId = ++this.stopRequestId;
    this.stopTranscribeInFlight = true;

    try {
      const text = await this.voiceService.stopAndTranscribe(this.recordingOwnerToken);
      if (requestId !== this.stopRequestId) {
        return;
      }
      
      if (text.trim()) {
        // 显示可编辑的转录结果，等待用户确认
        this.transcription.set(text);
        this.editableText = text;
      }
    } catch (e) {
      this.logger.error('BlackBoxRecorder', 'Recording failed', e);
    } finally {
      if (requestId === this.stopRequestId) {
        this.stopTranscribeInFlight = false;
      }
    }
  }

  /**
   * 清除转录状态
   */
  private clearTranscription(): void {
    this.transcription.set('');
    this.editableText = '';
  }

  /**
   * 移除所有全局事件监听
   */
  private removeGlobalListeners(): void {
    const cleanups = this.globalCleanups;
    this.globalCleanups = [];

    for (const cleanup of cleanups) {
      try {
        cleanup();
      } catch (err) {
        this.logger.error('BlackBoxRecorder', 'Failed to remove global listener', err instanceof Error ? err.message : String(err));
      }
    }
  }
}
