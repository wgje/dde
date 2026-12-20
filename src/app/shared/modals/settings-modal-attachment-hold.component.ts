import { ChangeDetectionStrategy, Component, EventEmitter, Input, OnChanges, Output, signal } from '@angular/core';
import type { AttachmentRestoreHoldRegistryReleaseMode } from '../../../services/attachment-restore-hold-registry.types';
import type { AttachmentHoldAction, AttachmentHoldEntryView } from './settings-modal/attachment-hold-ui.service';

const MODE_LABELS: Record<AttachmentRestoreHoldRegistryReleaseMode, string> = {
  published: '释放保护',
  abandoned: '放弃保护',
  settled: '释放已删目标',
};

/** Compact manual review of attachment restore holds; every mutation is user-triggered. */
@Component({
  selector: 'app-settings-modal-attachment-hold',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <section data-testid="attachment-hold" class="settings-section space-y-1 border-t border-slate-200/70 pt-4 pb-3 dark:border-stone-700">
      <h3 class="text-xs leading-5 font-semibold text-slate-800 dark:text-stone-200 px-3">附件恢复保护</h3>
      <div class="settings-section-body px-3 py-2 space-y-2">
        @for (entry of entries; track entry.runId) {
          <div data-testid="attachment-hold-row" class="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-200/70 dark:border-stone-700 px-3 py-2">
            <div class="min-w-0">
              <div data-testid="attachment-hold-status" class="text-xs font-medium text-slate-800 dark:text-stone-200 truncate">{{ entry.status }}</div>
              @if (entry.detail) {
                <div data-testid="attachment-hold-detail" class="text-xs text-slate-500 dark:text-stone-400 truncate">{{ entry.detail }}</div>
              }
            </div>
            <div class="flex items-center gap-1.5 flex-shrink-0">
              @if (busyRunId === entry.runId) {
                <span data-testid="attachment-hold-busy" class="text-xs text-slate-500 dark:text-stone-400">处理中…</span>
              } @else if (confirming() === entry.runId) {
                <button data-testid="attachment-hold-confirm" (click)="confirmSettled(entry.runId)" class="min-h-9 px-3 py-1.5 rounded-md bg-slate-700 dark:bg-stone-200 text-white dark:text-stone-900 text-xs font-medium">确认释放</button>
                <button data-testid="attachment-hold-cancel" (click)="confirming.set(null)" class="min-h-9 px-3 py-1.5 rounded-md border border-slate-200 dark:border-stone-600 text-xs font-medium text-slate-700 dark:text-stone-200">取消</button>
              } @else {
                @for (mode of entry.modes; track mode) {
                  <button [attr.data-testid]="'attachment-hold-' + mode" (click)="request(entry.runId, mode)"
                    class="min-h-9 px-3 py-1.5 rounded-md border border-slate-200 dark:border-stone-600 text-xs font-medium text-slate-700 dark:text-stone-200 hover:bg-slate-100 dark:hover:bg-stone-700">{{ label(mode) }}</button>
                }
                @if (entry.canVerify) {
                  <button data-testid="attachment-hold-verify" (click)="verify(entry.runId)"
                    class="min-h-9 px-3 py-1.5 rounded-md border border-slate-200 dark:border-stone-600 text-xs font-medium text-slate-700 dark:text-stone-200 hover:bg-slate-100 dark:hover:bg-stone-700">核对</button>
                }
                @if (entry.canRetryAbandoned) {
                  <button data-testid="attachment-hold-retry-abandoned" (click)="retryAbandoned(entry.runId)"
                    class="min-h-9 px-3 py-1.5 rounded-md border border-slate-200 dark:border-stone-600 text-xs font-medium text-slate-700 dark:text-stone-200 hover:bg-slate-100 dark:hover:bg-stone-700">重试放弃</button>
                }
              }
            </div>
          </div>
        }
        @if (notice) {
          <div data-testid="attachment-hold-notice" class="text-xs text-slate-600 dark:text-stone-300">{{ notice }}</div>
        }
        @if (error) {
          <div data-testid="attachment-hold-error" class="text-xs text-red-600 dark:text-red-400">{{ error }}</div>
        }
        <button data-testid="attachment-hold-refresh" (click)="action.emit({ kind: 'refresh' })" class="min-h-9 px-1 text-xs font-medium text-slate-600 dark:text-stone-300">刷新</button>
      </div>
    </section>
  `,
})
export class SettingsModalAttachmentHoldComponent implements OnChanges {
  @Input() entries: readonly AttachmentHoldEntryView[] = [];
  @Input() busyRunId: string | null = null;
  @Input() notice = '';
  @Input() error = '';
  @Output() readonly action = new EventEmitter<AttachmentHoldAction>();
  readonly confirming = signal<string | null>(null);

  ngOnChanges(): void {
    const runId = this.confirming();
    if (runId === null) return;
    const entry = this.entries.find(candidate => candidate.runId === runId);
    if (!entry || !entry.modes.includes('settled')) this.confirming.set(null);
  }

  label(mode: AttachmentRestoreHoldRegistryReleaseMode): string {
    return MODE_LABELS[mode];
  }

  request(runId: string, mode: AttachmentRestoreHoldRegistryReleaseMode): void {
    // Settled only releases protection for a target that is already deleted; it
    // never deletes anything. The claim is irreversible, so require a second click.
    if (mode === 'settled') {
      this.confirming.set(runId);
      return;
    }
    this.action.emit({ kind: 'release', runId, mode });
  }

  verify(runId: string): void {
    // Read-back only; the service still rechecks evidence and identity.
    const entry = this.entries.find(candidate => candidate.runId === runId);
    if (!entry || !entry.canVerify) return;
    this.action.emit({ kind: 'verify', runId });
  }

  retryAbandoned(runId: string): void {
    const entry = this.entries.find(candidate => candidate.runId === runId);
    if (!entry?.canRetryAbandoned) return;
    this.action.emit({ kind: 'retry-abandoned', runId });
  }

  confirmSettled(runId: string): void {
    this.confirming.set(null);
    const entry = this.entries.find(candidate => candidate.runId === runId);
    // Records can change while the confirmation is open; never release a mode
    // the current evidence no longer allows.
    if (!entry || !entry.modes.includes('settled')) return;
    this.action.emit({ kind: 'release', runId, mode: 'settled' });
  }
}
