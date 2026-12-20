import { ChangeDetectionStrategy, Component, EventEmitter, Input, Output } from '@angular/core';
import { FlowViewComponent } from '../../features/flow/components/flow-view.component';

@Component({
  selector: 'app-deferred-flow-view',
  standalone: true,
  imports: [FlowViewComponent],
  template: `
    @defer (when loadNow; prefetch when prefetch) {
      <app-flow-view class="block h-full w-full" (goBackToText)="goBackToText.emit()" />
    } @placeholder {
      @if (loadNow) {
        <div class="flex h-full w-full items-center justify-center text-stone-400">
          <div class="animate-spin rounded-full h-8 w-8 border-b-2 border-indigo-600"></div>
        </div>
      } @else {
        <div class="flex h-full w-full items-center justify-center text-stone-400">
          <button data-testid="flow-view-tab" (click)="loadNow = true" class="px-3 py-1.5 rounded-lg border border-stone-300/80 dark:border-stone-600/80 text-xs text-stone-600 dark:text-stone-300 hover:bg-stone-100/80 dark:hover:bg-stone-800/80 transition-colors">进入流程图</button>
        </div>
      }
    } @error {
      <div class="flex h-full w-full flex-col items-center justify-center gap-4 p-4 text-stone-500">
        <p class="text-sm text-center">流程图加载失败</p>
        <button (click)="loadNow = true" class="px-4 py-2 bg-indigo-500 text-white rounded-lg text-sm hover:bg-indigo-600 transition-colors">刷新页面</button>
      </div>
    }
  `,
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class DeferredFlowViewComponent {
  @Input() loadNow = false;
  @Input() prefetch = false;
  @Output() readonly goBackToText = new EventEmitter<void>();
}
