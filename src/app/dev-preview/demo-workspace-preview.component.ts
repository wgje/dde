import { DEMO_BANNER_STORAGE } from '../shared/components/demo-banner-storage.token';
import { ChangeDetectionStrategy, Component, computed, input, signal, inject } from '@angular/core';
import { DemoBannerComponent } from '../shared/components/demo-banner.component';
import { DemoWorkspaceService } from '../../services/demo-workspace.service';
import { AuthService } from '../../services/auth.service';
import { WorkspaceModalCoordinatorService } from '../../services/workspace-modal-coordinator.service';
export class DemoWorkspaceMemory {
  readonly result = signal('');
  readonly mode = 'demo';
  isEnabled(): boolean { return true; }
  isDevelopmentPreviewAvailable(): boolean { return true; }
  reset(): Promise<void> { this.result.set('新演示已就绪，原数据保留'); return Promise.resolve(); }
  openRealWorkspace(): void {}
  openFocusExample(): void {}
}
@Component({ selector: 'app-demo-workspace-preview', standalone: true,
  imports: [DemoBannerComponent], changeDetection: ChangeDetectionStrategy.OnPush,
  providers: [{provide:DEMO_BANNER_STORAGE,useFactory:()=>{const rows=new Map<string,string>();return {getItem:(key:string)=>rows.get(key)??null,setItem:(key:string,value:string)=>{rows.set(key,value);},removeItem:(key:string)=>{rows.delete(key);}};}}, DemoWorkspaceMemory, { provide: DemoWorkspaceService, useExisting: DemoWorkspaceMemory },
    { provide: AuthService, useValue: { currentUserId: () => null } },
    { provide: WorkspaceModalCoordinatorService, useValue: { openSettings() {}, openDashboard() {}, openTrashModal() {} } }],
  template: '<section data-testid="demo-workspace-preview"><app-demo-banner />@if(result()){<output>{{ result() }}</output>}</section>',
})
export class DemoWorkspacePreviewComponent {
  readonly state = input('default');
  readonly memory = inject(DemoWorkspaceMemory);
  readonly result = computed(() => this.memory.result() || (this.state() === 'reset-result' ? '新演示已就绪，原数据保留' : ''));
}
