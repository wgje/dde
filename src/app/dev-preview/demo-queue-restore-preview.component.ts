import { ChangeDetectionStrategy, Component, Input, OnChanges, signal } from '@angular/core';
import { SettingsModalQueueRestoreComponent } from '../shared/modals/settings-modal-queue-restore.component';

/** A new component-local fixture on every mount. No persistence, auth, file or cloud providers. */
@Component({
  selector: 'app-demo-queue-restore-preview', standalone: true,
  imports: [SettingsModalQueueRestoreComponent], changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <app-settings-modal-queue-restore [preview]="preview" [step]="done() ? 'done' : 'preview'"
      [resultText]="message()" [evidenceAvailable]="done()" (confirmed)="confirm()"
      (cancelled)="reset()" (evidenceRequested)="inspectEvidence()" />
  `,
})
export class DemoQueueRestorePreviewComponent implements OnChanges {
  @Input() state = 'preview';
  readonly fixtureId = crypto.randomUUID();
  readonly preview = { pending: 2, deadLettersEvidence: 1, archivesEvidence: true, wasFrozen: true };
  readonly done = signal(false);
  readonly message = signal('已合并 2 个待同步操作，保持待核对 HOLD；原始证据已保留，未执行同步或解除冻结。');
  readonly actionCount = signal(0);
  ngOnChanges(): void { this.done.set(this.state === 'restored'); this.actionCount.set(0); }
  confirm(): void { this.actionCount.update(value => value + 1); this.done.set(true); }
  reset(): void { this.done.set(false); this.actionCount.set(0); }
  inspectEvidence(): void { this.message.set('本例原始证据保留在组件内存中；没有读取或写入真实文件。'); }
}
