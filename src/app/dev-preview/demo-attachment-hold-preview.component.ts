import { ChangeDetectionStrategy, Component, Input, OnChanges, SimpleChanges } from '@angular/core';
import { SettingsModalAttachmentHoldComponent } from '../shared/modals/settings-modal-attachment-hold.component';
import type { AttachmentHoldAction, AttachmentHoldEntryView } from '../shared/modals/settings-modal/attachment-hold-ui.service';

const READY: AttachmentHoldEntryView = {
  runId: 'preview-run-ready', status: '本地已恢复', detail: '12 个对象 · 12-13 08:20', modes: ['published', 'settled'], canVerify: false,
};
const STALE: AttachmentHoldEntryView = {
  runId: 'preview-run-stale', status: '服务端不一致', detail: '4 个对象 · 12-13 07:58', modes: [], canVerify: false,
};
const UNCONFIRMED: AttachmentHoldEntryView = {
  runId: 'preview-run-unconfirmed', status: '结果未确认', detail: '9 个对象 · 12-13 07:41', modes: [], canVerify: true,
};
const ABANDONED: AttachmentHoldEntryView = {
  runId: 'preview-run-abandoned', status: '需人工核对', detail: '6 个对象 · 12-13 07:36', modes: [], canVerify: false,
  canRetryAbandoned: true,
};

/** Memory-only preview; no auth, registry, storage or network is touched. */
@Component({
  selector: 'app-demo-attachment-hold-preview',
  standalone: true,
  imports: [SettingsModalAttachmentHoldComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div data-testid="demo-attachment-hold-preview" style="max-width:420px">
      <app-settings-modal-attachment-hold
        [entries]="entries" [busyRunId]="busyRunId" [notice]="notice" [error]="error"
        (action)="handle($event)" />
    </div>
  `,
})
export class DemoAttachmentHoldPreviewComponent implements OnChanges {
  @Input() state = 'review';
  entries: readonly AttachmentHoldEntryView[] = [READY, STALE, UNCONFIRMED];
  busyRunId: string | null = null;
  notice = '';
  error = '';

  ngOnChanges(changes: SimpleChanges): void {
    if (!changes['state']) return;
    // Result states pre-render the outcome; opening the URL never runs an action.
    this.busyRunId = this.state === 'busy' ? READY.runId : null;
    this.notice = this.state === 'released-result' ? '保护已释放'
      : this.state === 'unconfirmed-result' ? '释放结果未确认，已保留记录'
      : this.state === 'verify-result' ? '已确认保护已释放'
      : this.state === 'retry-abandoned-result' ? '重试放弃已完成（预览）'
      : '';
    this.error = '';
    if (this.state === 'release-available' || this.state === 'busy') this.entries = [READY];
    else if (this.state === 'verify-available') this.entries = [UNCONFIRMED];
    else if (this.state === 'verify-result') this.entries = [{ ...UNCONFIRMED, status: '已结束', canVerify: false }];
    else if (this.state === 'retry-abandoned-available') this.entries = [ABANDONED];
    else if (this.state === 'retry-abandoned-result') this.entries = [{ ...ABANDONED, status: '已结束', canRetryAbandoned: false }];
    else if (this.state === 'released-result') this.entries = [{ ...READY, status: '已结束', modes: [] }];
    else if (this.state === 'unconfirmed-result') this.entries = [UNCONFIRMED];
    else this.entries = [READY, STALE, UNCONFIRMED];
  }

  handle(action: AttachmentHoldAction): void {
    if (action.kind === 'refresh') {
      this.notice = '已刷新（预览）';
      return;
    }
    if (action.kind === 'verify') {
      this.notice = '已确认保护已释放（预览）';
      this.entries = this.entries.map(entry => entry.runId === action.runId
        ? { ...entry, status: '已结束', canVerify: false, canRetryAbandoned: false } : entry);
      return;
    }
    if (action.kind === 'retry-abandoned') {
      this.notice = '已请求重试放弃（预览）';
      this.entries = this.entries.map(entry => entry.runId === action.runId
        ? { ...entry, status: '已结束', canRetryAbandoned: false } : entry);
      return;
    }
    this.notice = action.mode === 'abandoned' ? '已请求放弃保护（预览）' : '已请求释放保护（预览）';
  }
}
