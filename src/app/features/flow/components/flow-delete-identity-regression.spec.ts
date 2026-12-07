import { TestBed, type ComponentFixture } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { NO_ERRORS_SCHEMA, signal } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { describe, it, expect, afterEach, vi } from 'vitest';
import { FlowViewComponent } from './flow-view.component';
import { FlowDeleteConfirmComponent } from './flow-delete-confirm.component';
import { UiStateService } from '../../../../services/ui-state.service';
import { ProjectStateService } from '../../../../services/project-state.service';
import { LoggerService } from '../../../../services/logger.service';
import { FlowDiagramService } from '../services/flow-diagram.service';
import { FlowLogicExportService } from '../services/flow-logic-export.service';
import { FlowZoomService } from '../services/flow-zoom.service';
import { FlowSelectionService } from '../services/flow-selection.service';
import { FlowLayoutService } from '../services/flow-layout.service';
import { FlowDragDropService } from '../services/flow-drag-drop.service';
import { FlowTouchService } from '../services/flow-touch.service';
import { FlowLinkService } from '../services/flow-link.service';
import { FlowTaskOperationsService } from '../services/flow-task-operations.service';
import { FlowSwipeGestureService } from '../services/flow-swipe-gesture.service';
import { FlowCascadeAssignService } from '../services/flow-cascade-assign.service';
import { FlowKeyboardService } from '../services/flow-keyboard.service';
import { FlowPaletteResizeService } from '../services/flow-palette-resize.service';
import { FlowBatchDeleteService } from '../services/flow-batch-delete.service';
import { FlowSelectModeService } from '../services/flow-select-mode.service';
import { FlowMobileDrawerService } from '../services/flow-mobile-drawer.service';
import { FlowDiagramEffectsService } from '../services/flow-diagram-effects.service';
import { FlowEventRegistrationService } from '../services/flow-event-registration.service';
import { FlowViewCleanupService } from '../services/flow-view-cleanup.service';
import { FlowDiagramRetryService } from '../services/flow-diagram-retry.service';
import { FlowViewCloudSaveService } from '../services/flow-view-cloud-save.service';
import type { Task } from '../../../../models';

const task: Task={id:'task-a',title:'可删除任务',content:'',stage:1,parentId:null,order:1,rank:1,status:'active',x:0,y:0,displayId:'1',createdDate:'2026-12-06'};
const deferred=<T,>()=>{let resolve!:(v:T)=>void;const promise=new Promise<T>(r=>resolve=r);return{promise,resolve}};
async function mount(){
 const confirmDef=(FlowDeleteConfirmComponent as unknown as {ɵcmp:{inputs:Record<string,unknown>;outputs:Record<string,unknown>}}).ɵcmp;
 confirmDef.inputs={...confirmDef.inputs};
 confirmDef.outputs={...confirmDef.outputs};
 for(const name of ['task','keepChildren','hasChildren','isMobile','pending']) confirmDef.inputs[name]=[name,1,null];
 for(const name of ['cancel','confirm','keepChildrenChange']) confirmDef.outputs[name]=name;
 const tasks=signal<Task[]>([task]);const activeProjectId=signal<string|null>('p');let activeGeneration=1;
 const project={activeProjectId,activeProject:signal({id:'p',name:'P',tasks:[task],connections:[]}),tasks,getTask:(id:string)=>tasks().find(t=>t.id===id)??null,compressDisplayId:(id:string)=>id,getTaskConnections:()=>({incoming:[],outgoing:[]}),captureActiveProjectOwner:()=>({projectId:activeProjectId(),generation:activeGeneration}),isActiveProjectOwnerCurrent:(owner:{projectId:string|null;generation:number})=>owner.projectId===activeProjectId()&&owner.generation===activeGeneration,setGeneration:(n:number)=>{activeGeneration=n;}};
 const operations={deleteTask:vi.fn(async()=>true),hasChildren:vi.fn(()=>false),addSiblingTask:vi.fn(async()=>null),addChildTask:vi.fn(async()=>null),focusTitleInput:vi.fn(),archiveTask:vi.fn(async()=>null),parkTask:vi.fn(),handleAttachmentError:vi.fn(),handleTaskDetailPersistError:vi.fn()};
 const diagram={diagramInstance:null,error:signal<string|null>(null),isInitialized:false,updateDiagram:vi.fn()};const ref={destroy:vi.fn()};
 const effects={createCenterCommandEffect:()=>ref,createConnectionsEffect:()=>ref,createExternalSourceLinksEffect:()=>ref,createRelationDisplayEffect:()=>ref,createRetryCommandEffect:()=>ref,createSearchEffect:()=>ref,createSelectionSyncEffect:()=>ref,createTasksEffect:()=>ref,createThemeEffect:()=>ref,scheduleRafDiagramUpdate:vi.fn()};
 await TestBed.configureTestingModule({
  imports: [FlowViewComponent],
  providers: [{provide:UiStateService,useValue:{isMobile:signal(true),isFlowDetailOpen:signal(true),activeView:signal('flow'),markEditing:vi.fn()}},{provide:ProjectStateService,useValue:project},{provide:LoggerService,useValue:{category:()=>({debug:vi.fn(),info:vi.fn(),warn:vi.fn(),error:vi.fn()})}},{provide:FlowDiagramService,useValue:diagram},{provide:FlowLogicExportService,useValue:{}},{provide:FlowZoomService,useValue:{}},{provide:FlowSelectionService,useValue:{markDestroyed:vi.fn(),hasMultipleSelection:signal(false),selectionCount:signal(0),clearSelection:vi.fn()}},{provide:FlowLayoutService,useValue:{}},{provide:FlowDragDropService,useValue:{isDropTargetActive:signal(false)}},{provide:FlowTouchService,useValue:{activate:vi.fn(),draggingId:signal(null),uninstallDiagramDragGhostListeners:vi.fn()}},{provide:FlowLinkService,useValue:{activate:vi.fn(),connectionEditorData:signal(null),connectionEditorPos:signal({x:0,y:0}),getConnectionTasks:()=>[],isHintOnlyStartupReadOnly:signal(false),isLinkMode:signal(false),linkActionMenu:signal(null),linkDeleteHint:signal(null),linkSourceTask:signal(null),linkTypeDialog:signal(null)}},{provide:FlowTaskOperationsService,useValue:operations},{provide:FlowSwipeGestureService,useValue:{}},{provide:FlowCascadeAssignService,useValue:{dialogData:signal(null)}},{provide:FlowKeyboardService,useValue:{}},{provide:FlowPaletteResizeService,useValue:{}},{provide:FlowBatchDeleteService,useValue:{dialogData:signal(null)}},{provide:FlowSelectModeService,useValue:{isSelectMode:signal(false)}},{provide:FlowMobileDrawerService,useValue:{setupDrawerEffects:()=>[]}},{provide:FlowDiagramEffectsService,useValue:effects},{provide:FlowEventRegistrationService,useValue:{}},{provide:FlowViewCleanupService,useValue:{performCleanup:vi.fn()}},{provide:FlowDiagramRetryService,useValue:{getIdleInitHandle:()=>null,hasReachedRetryLimit:signal(false),isRetrying:signal(false),resetState:vi.fn(),scheduleDiagramInit:vi.fn()}},{provide:FlowViewCloudSaveService,useValue:{}}],
})
  .overrideComponent(FlowViewComponent, {
    set: { imports: [CommonModule, FormsModule, FlowDeleteConfirmComponent], schemas: [NO_ERRORS_SCHEMA] },
  })
  .compileComponents();


 const fixture=TestBed.createComponent(FlowViewComponent);fixture.detectChanges();const view=fixture.componentInstance;view.selectedTaskId.set(task.id);fixture.detectChanges();return{fixture,view,tasks,activeProjectId,project,operations,diagram};
}
const confirm=async(s:Awaited<ReturnType<typeof mount>>)=>{s.view.deleteTask(task);s.fixture.detectChanges();return s.view.deleteConfirmTask();};
describe('FlowView delete confirmation identity continuity',()=>{
  it('mounts the real confirmation leaf at the shared mobile/desktop root', async()=>{
    const s=await mount();
    expect(await confirm(s)).not.toBeNull();
    s.fixture.detectChanges();
    const leaves=s.fixture.debugElement.queryAll(By.css('app-flow-delete-confirm'));
    expect(leaves).toHaveLength(1);
    expect((leaves[0].componentInstance as FlowDeleteConfirmComponent).task()).not.toBeNull();
    s.fixture.destroy();
  });
 it('opens confirmation for a stale same-id rendered task after input persistence replaces its object',async()=>{const s=await mount();const replacement={...task,title:'已保存的新标题',updatedAt:'2026-12-06T00:00:01Z'};s.tasks.set([replacement]);s.fixture.detectChanges();const opened=await confirm(s);expect(opened?.title).toBe('已保存的新标题');s.fixture.destroy();});
 it('does not let a stale rendered object drive non-delete structural actions',async()=>{const s=await mount();const replacement={...task,parentId:'new-parent',stage:3,status:'completed' as const};s.tasks.set([replacement]);s.fixture.detectChanges();await s.view.addSiblingTask(task);await s.view.addChildTask(task);await s.view.archiveTask(task);expect(s.operations.addSiblingTask).not.toHaveBeenCalled();expect(s.operations.addChildTask).not.toHaveBeenCalled();expect(s.operations.archiveTask).not.toHaveBeenCalled();s.fixture.destroy();});
  it('does not let a pending delete settle a rebuilt same-id project incarnation', async()=> {
    const s=await mount(); await confirm(s);
    let resolve!: (value:boolean)=>void;
    s.operations.deleteTask.mockReturnValueOnce(new Promise<boolean>(r=>{resolve=r}));
    const pending=s.view.confirmDelete(false);
    expect(s.operations.deleteTask).toHaveBeenCalledOnce();
    s.project.setGeneration(2);
    // Explicitly sync the authoritative generation even when its project ID is unchanged.
    s.view.deleteTask(task); s.fixture.detectChanges();
    s.view.selectedTaskId.set(task.id); s.view.deleteTask(task); s.fixture.detectChanges();
    const newer=s.view.deleteConfirmTask();expect(newer).not.toBeNull();
    resolve(true);await pending;s.fixture.detectChanges();
    expect(s.view.deleteConfirmTask()).toBe(newer);
    expect(s.view.selectedTaskId()).toBe(task.id);
    s.fixture.destroy();
  });
it('rejects deletion demand from a stale task after project identity changes',async()=>{const s=await mount();s.activeProjectId.set('q');s.fixture.detectChanges();await confirm(s);expect(s.view.deleteConfirmTask()).toBeNull();s.fixture.destroy();});
 it('rejects deletion demand when current task selection no longer matches',async()=>{const s=await mount();s.view.selectedTaskId.set('task-b');s.fixture.detectChanges();await confirm(s);expect(s.view.deleteConfirmTask()).toBeNull();s.fixture.destroy();});
});
