import { signal } from '@angular/core';
import { FieldSaveTracker } from '../../../../utils/field-save-tracker';

type PlannerSaveField = 'planner' | 'expectedMinutes' | 'waitMinutes' | 'cognitiveLoad';

interface FlowTaskDetailPlannerSaveControllerOptions {
  isScopeActive: (taskId: string) => boolean;
  markForCheck: () => void;
}

export class FlowTaskDetailPlannerSaveController {
  readonly state = signal<'idle' | 'saving' | 'failed'>('idle');
  private readonly saves = new FieldSaveTracker<PlannerSaveField>();
  private scopeTaskId: string | null = null;
  private destroyed = false;

  constructor(private readonly options: FlowTaskDetailPlannerSaveControllerOptions) {}

  setScope(taskId: string | null): void {
    if (taskId === this.scopeTaskId) {
      return;
    }

    this.scopeTaskId = taskId;
    this.invalidate();
  }

  async persist(taskId: string, save: () => Promise<boolean>, field: PlannerSaveField = 'planner'): Promise<boolean> {
    const ticket = this.isScopeCurrent(taskId) ? this.saves.start(field) : null;
    if (ticket) this.state.set(this.saves.state);

    let saved = false;
    try {
      saved = await save();
    } catch {
      saved = false;
    }

    if (ticket && this.isScopeCurrent(taskId) && this.saves.finish(ticket, saved)) {
      this.state.set(this.saves.state);
      this.options.markForCheck();
    }
    return saved;
  }

  destroy(): void {
    if (this.destroyed) {
      return;
    }

    this.destroyed = true;
    this.scopeTaskId = null;
    this.invalidate();
  }

  private isScopeCurrent(taskId: string): boolean {
    return !this.destroyed
      && this.scopeTaskId === taskId
      && this.options.isScopeActive(taskId);
  }

  private invalidate(): void {
    this.saves.reset();
    this.state.set('idle');
  }
}
