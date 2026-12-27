import { ChangeDetectionStrategy, Component, computed, inject, Injector, Input, signal } from '@angular/core';
import { ActionQueueService } from '../../../../services/action-queue.service';
import { WorkspaceModalCoordinatorService } from '../../../../services/workspace-modal-coordinator.service';

@Component({
  selector: 'app-dock-focus-sync-recovery',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @if (hasFailedSync()) {
      <button type="button" aria-label="查看专注同步错误" data-testid="focus-sync-recovery" (click)="openQueue()">
        同步错误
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
  readonly hasFailedSync = computed(() => {
    const id = this.selectedSession();
    return !!id && this.queue.deadLetterQueue().some(({ action }) =>
      action.entityType === 'focus-session' && action.entityId === id,
    );
  });

  openQueue(): void {
    if (!this.hasFailedSync()) return;
    void this.injector.get(WorkspaceModalCoordinatorService).openDashboard({ initialTab: 'queue' });
  }
}
