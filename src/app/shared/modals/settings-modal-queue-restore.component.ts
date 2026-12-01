import { ChangeDetectionStrategy, Component, EventEmitter, Input, Output } from '@angular/core';
import type { QueueEscapePreview } from './settings-modal/local-backup-queue-escape.helpers';

@Component({
  selector: 'app-settings-modal-queue-restore', standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <section data-testid="settings-queue-restore" aria-label="待同步队列恢复" class="space-y-2 text-xs">
      <h3 class="font-bold">恢复待同步队列</h3>
      <p data-testid="queue-restore-pending-count">待同步操作 {{ preview.pending }} 个</p>
      <p>失败记录 {{ preview.deadLettersEvidence }} 条、冻结状态和归档信息保留在原始证据中，等待人工核对。</p>
      <p>恢复会合并本机已有队列，保留已有冻结，恢复过程不发送云端请求。</p>
      @if (preview.wasFrozen) { <p data-testid="queue-restore-review-hold">原包标记为冻结，恢复的操作保持待核对 HOLD，不会自动执行。</p> }
      @if (step === 'preview') {
        <p>确认后只恢复待同步操作，不恢复失败记录或执行这些操作。</p>
        <button type="button" data-testid="queue-restore-confirm" (click)="confirmed.emit()"
          class="rounded bg-emerald-600 px-3 py-1 text-white">确认恢复队列</button>
      }
      @if (step === 'restoring') { <p role="status">正在保存原始证据并核对本地队列…</p> }
      @if (step === 'done') { <p role="status" data-testid="queue-restore-result">{{ resultText }}</p> }
      @if (step === 'error') { <p role="alert" data-testid="queue-restore-error">{{ errorText }}</p> }
      @if (evidenceAvailable) {
        <button type="button" data-testid="queue-restore-evidence" (click)="evidenceRequested.emit()"
          class="rounded border px-3 py-1">下载原始恢复包（含失败记录证据）</button>
      }
      @if (step !== 'restoring') {
        <button type="button" (click)="cancelled.emit()" class="rounded border px-3 py-1">
          {{ step === 'preview' ? '取消' : '关闭' }}
        </button>
      }
    </section>
  `,
})
export class SettingsModalQueueRestoreComponent {
  @Input() preview: QueueEscapePreview = { pending: 0, deadLettersEvidence: 0, archivesEvidence: false, wasFrozen: false };
  @Input() step = 'preview';
  @Input() resultText = '';
  @Input() errorText = '';
  @Input() evidenceAvailable = false;
  @Output() readonly confirmed = new EventEmitter<void>();
  @Output() readonly cancelled = new EventEmitter<void>();
  @Output() readonly evidenceRequested = new EventEmitter<void>();
}
