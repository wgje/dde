import { ChangeDetectionStrategy, Component, computed, inject, Injector, Input, signal } from '@angular/core';
import { ActionQueueService } from '../../../../services/action-queue.service';
import { WorkspaceModalCoordinatorService } from '../../../../services/workspace-modal-coordinator.service';
import { projectActionQueueDeadLetterCounts } from '../../../../services/action-queue-dead-letter-counts.helpers';

@Component({
  selector: 'app-dock-focus-sync-recovery',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @if (syncLabel(); as label) {
      <button type="button" [attr.aria-label]="'查看专注同步' + label" data-testid="focus-sync-recovery" (click)="openQueue()">
        {{ label === '失败' ? '同步失败' : label }}
      </button>
    }
  `,
  styles: [`
    button { min-width: 44px; min-height: 44px; padding-inline: 5px; white-space: nowrap; border-radius: 7px; color: var(--dock-palette-wait, #f1c68d); }
    button:hover, button:focus-visible { background: var(--dock-palette-hover, rgba(255, 255, 255, .09)); }
  `],
})
export class DockFocusSyncRecoveryComponent {
  private readonly queue = inject(ActionQueueService);
  private readonly injector = inject(Injector);
  private readonly selectedSession = signal<string | null>(null);
  @Input() set sessionId(value: string | null) { this.selectedSession.set(value); }
  readonly syncLabel = computed(() => {
    const id = this.selectedSession();
    if (!id) return null;
    const counts = projectActionQueueDeadLetterCounts(this.queue.deadLetterQueue().filter(({ action }) =>
      action.entityType === 'focus-session' && action.entityId === id,
    ));
    return counts.total > counts.actionableFailures ? '待核对' : counts.total ? '失败' : null;
  });

  openQueue(): void {
    if (!this.syncLabel()) return;
    void this.injector.get(WorkspaceModalCoordinatorService).openDashboard({ initialTab: 'queue' });
  }
}
