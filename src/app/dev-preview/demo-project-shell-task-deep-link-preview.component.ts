import {
  ChangeDetectionStrategy,
  Component,
  Injectable,
  Input,
  OnChanges,
  SimpleChanges,
  inject,
  signal,
} from '@angular/core';

import {
  ProjectShellTaskDeepLinkController,
  type ProjectShellTaskDeepLinkControllerOptions,
  type ProjectShellTaskDeepLinkRouteResult,
} from '../core/shell/project-shell-task-deep-link.controller';
import { ToastContainerComponent } from '../shared/components/toast-container.component';
import { ToastService, type ToastMessage, type ToastOptions, type ToastType } from '../../services/toast.service';
import { UiStateService } from '../../services/ui-state.service';

type DeepLinkPreviewMode = 'valid' | 'archived' | 'cross-project';
type DeepLinkPreviewState =
  | 'valid-before'
  | 'valid-result'
  | 'archived-before'
  | 'archived-result'
  | 'cross-project-before'
  | 'cross-project-result';

interface PreviewTaskRow {
  readonly id: string;
  readonly status: 'active' | 'archived';
  readonly deletedAt?: string | null;
}

interface DeepLinkPreviewFixture {
  readonly mode: DeepLinkPreviewMode;
  readonly projectId: string;
  readonly targetId: string;
  readonly scopedTasks: readonly PreviewTaskRow[];
  readonly globalTask: PreviewTaskRow;
}

@Injectable()
class DeepLinkPreviewToastMemory {
  private sequence = 0;
  private readonly records = signal<ToastMessage[]>([]);
  readonly messages = this.records.asReadonly();
  readonly hasMessages = (): boolean => this.records().length > 0;

  info(title: string, message?: string, options?: unknown): void {
    this.show('info', title, message, options);
  }

  warning(title: string, message?: string, options?: unknown): void {
    this.show('warning', title, message, options);
  }

  success(title: string, message?: string, options?: unknown): void {
    this.show('success', title, message, options);
  }

  error(title: string, message?: string, options?: unknown): void {
    this.show('error', title, message, options);
  }

  dismiss(id: string): void {
    this.records.update(rows => rows.filter(row => row.id !== id));
  }

  clear(): void {
    this.records.set([]);
  }

  private show(type: ToastType, title: string, message: string | undefined, options: unknown): void {
    const normalized = typeof options === 'number'
      ? { duration: options }
      : (options as ToastOptions | undefined) ?? {};
    this.records.set([{
      id: `deep-link-preview-toast-${++this.sequence}`,
      type,
      title,
      message,
      duration: normalized.duration ?? 0,
      createdAt: Date.now(),
      action: normalized.action,
    }]);
  }
}

/**
 * Isolated preview for the real ProjectShellTaskDeepLinkController.
 * Fixtures are memory-only; the browser router, workspace, auth, network and
 * persistence are never touched. Result links render an already-recorded state
 * and do not invoke the controller until the user returns to a before link.
 */
@Component({
  selector: 'app-demo-project-shell-task-deep-link-preview',
  standalone: true,
  imports: [ToastContainerComponent],
  providers: [
    DeepLinkPreviewToastMemory,
    { provide: ToastService, useExisting: DeepLinkPreviewToastMemory },
    { provide: UiStateService, useValue: { isMobile: () => false } },
  ],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <section
      data-testid="task-deep-link-preview"
      class="deep-link-preview"
      [attr.data-state]="state"
      [attr.data-mode]="fixture().mode">
      <div class="fixture-card">
        <p class="fixture-kicker">纯内存路径夹具</p>
        <dl>
          <div><dt>当前项目</dt><dd>{{ fixture().projectId }}</dd></div>
          <div><dt>目标 task</dt><dd>{{ fixture().targetId }} · {{ fixture().globalTask.status }}</dd></div>
          <div><dt>项目内候选</dt><dd>{{ fixture().scopedTasks.length }} 个</dd></div>
        </dl>
        @if (!isResultState()) {
          <button
            type="button"
            data-testid="task-deep-link-run"
            (click)="run()">
            运行内存深链
          </button>
        } @else {
          <p data-testid="task-deep-link-result-direct" class="direct-note">
            结果直链：仅展示已记录结果，不自动运行控制器或执行导航。
          </p>
        }
      </div>

      @if (outcome()) {
        <p data-testid="task-deep-link-result" role="status" class="result-line">
          {{ outcome() === 'flow' ? 'Flow 已发布' : '已回到工作区' }}
        </p>
        @if (selectedTaskId()) {
          <p data-testid="task-deep-link-selected">选中任务：{{ selectedTaskId() }}</p>
        }
        @if (navigationPath()) {
          <p data-testid="task-deep-link-navigation">路由回退：{{ navigationPath() }}</p>
        }
      }
      <p class="action-note">
        控制器调用 {{ invocationCount() }} 次；不读写真实项目、网络或本地存储。
      </p>
      <app-toast-container />
    </section>
  `,
  styles: [`
    :host { display: block; min-height: 260px; }
    .deep-link-preview { display: grid; gap: 12px; max-width: 720px; }
    .fixture-card { display: grid; gap: 12px; padding: 16px; border: 1px solid #d6d3d1; border-radius: 12px; background: #fafaf9; }
    .fixture-kicker { margin: 0; color: #57534e; font-size: 12px; }
    dl { display: grid; gap: 8px; margin: 0; }
    dl > div { display: grid; grid-template-columns: 110px minmax(0, 1fr); gap: 12px; }
    dt { color: #78716c; }
    dd { margin: 0; font-family: ui-monospace, monospace; overflow-wrap: anywhere; }
    button { justify-self: start; padding: 9px 14px; border: 0; border-radius: 8px; background: #0f766e; color: white; cursor: pointer; }
    .direct-note, .action-note { margin: 0; color: #57534e; font-size: 13px; }
    .result-line { margin: 0; padding: 10px 12px; border-radius: 10px; background: #dcfce7; color: #166534; }
    [data-mode="archived"] .result-line, [data-mode="cross-project"] .result-line { background: #fef3c7; color: #92400e; }
  `],
})
export class DemoProjectShellTaskDeepLinkPreviewComponent implements OnChanges {
  @Input() state: DeepLinkPreviewState | string = 'valid-before';

  private readonly toastMemory = inject(DeepLinkPreviewToastMemory);
  private controller: ProjectShellTaskDeepLinkController | null = null;
  private currentFixture: DeepLinkPreviewFixture = this.buildFixture('valid');

  readonly outcome = signal<ProjectShellTaskDeepLinkRouteResult | null>(null);
  readonly selectedTaskId = signal<string | null>(null);
  readonly navigationPath = signal('');
  readonly invocationCount = signal(0);
  readonly fixture = signal(this.currentFixture);

  constructor() {
    this.resetForState();
  }

  ngOnChanges(changes: SimpleChanges): void {
    if (changes['state']) this.resetForState();
  }

  isResultState(): boolean {
    return this.state.endsWith('-result');
  }

  run(): void {
    if (this.isResultState() || !this.controller) return;
    this.toastMemory.clear();
    this.outcome.set(null);
    this.selectedTaskId.set(null);
    this.navigationPath.set('');
    this.invocationCount.update(count => count + 1);
    const result = this.controller.handleTaskDeepLink(this.currentFixture.targetId, {
      projectId: this.currentFixture.projectId,
      degradeToWorkspaceOnMissing: false,
    });
    this.outcome.set(result);
  }

  private resetForState(): void {
    this.toastMemory.clear();
    this.outcome.set(null);
    this.selectedTaskId.set(null);
    this.navigationPath.set('');
    this.invocationCount.set(0);
    const mode = this.resolveMode(this.state);
    this.currentFixture = this.buildFixture(mode);
    this.fixture.set(this.currentFixture);
    this.controller = this.createController(this.currentFixture);

    if (!this.isResultState()) return;
    if (mode === 'valid') {
      this.outcome.set('flow');
      this.selectedTaskId.set(this.currentFixture.targetId);
      return;
    }
    this.outcome.set('workspace');
    this.navigationPath.set('/projects');
    this.toastMemory.warning('任务不存在', '请求的任务已失效，已返回工作区');
  }

  private createController(fixture: DeepLinkPreviewFixture): ProjectShellTaskDeepLinkController {
    const owner = Object.freeze({ projectId: fixture.projectId, generation: 1 });
    const options: ProjectShellTaskDeepLinkControllerOptions = {
      projectState: {
        tasks: () => [...fixture.scopedTasks],
        getTask: taskId => fixture.globalTask.id === taskId ? fixture.globalTask : null,
        captureActiveProjectOwner: () => owner,
        isActiveProjectOwnerCurrent: candidate => candidate === owner,
      },
      syncCoordinator: { isLoadingRemote: () => false },
      router: {
        navigate: async commands => {
          this.navigationPath.set(commands.map(String).join('/') || '/');
          return true;
        },
      },
      toast: {
        info: (title, message, toastOptions) => this.toastMemory.info(title, message, toastOptions),
        warning: (title, message, toastOptions) => this.toastMemory.warning(title, message, toastOptions),
        success: title => this.toastMemory.success(title),
      },
      taskOpsAdapter: { addFloatingTask: async () => false },
      flowCommand: {
        centerOnNode: taskId => {
          this.selectedTaskId.set(taskId);
        },
      },
      activateFlowIntent: () => {},
      setActiveView: () => {},
    };
    return new ProjectShellTaskDeepLinkController(options);
  }

  private buildFixture(mode: DeepLinkPreviewMode): DeepLinkPreviewFixture {
    const projectId = crypto.randomUUID();
    if (mode === 'archived') {
      const task: PreviewTaskRow = { id: crypto.randomUUID(), status: 'archived' };
      return {
        mode,
        projectId,
        targetId: task.id,
        scopedTasks: [task],
        globalTask: task,
      };
    }
    if (mode === 'cross-project') {
      const target: PreviewTaskRow = { id: crypto.randomUUID(), status: 'active' };
      const scopedTask: PreviewTaskRow = { id: crypto.randomUUID(), status: 'active' };
      return {
        mode,
        projectId,
        targetId: target.id,
        scopedTasks: [scopedTask],
        globalTask: target,
      };
    }
    const task: PreviewTaskRow = { id: crypto.randomUUID(), status: 'active' };
    return {
      mode,
      projectId,
      targetId: task.id,
      scopedTasks: [task],
      globalTask: task,
    };
  }

  private resolveMode(state: string): DeepLinkPreviewMode {
    if (state.startsWith('archived-')) return 'archived';
    if (state.startsWith('cross-project-')) return 'cross-project';
    return 'valid';
  }
}