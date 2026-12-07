import { By } from '@angular/platform-browser';
import { TestBed, type ComponentFixture } from '@angular/core/testing';
import { NO_ERRORS_SCHEMA, signal } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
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

function configuredModule(){
 const tasks=signal<Task[]>([task]); const activeProjectId=signal<string|null>('p'); let activeGeneration=1;
 const project={activeProjectId,activeProject:signal({id:'p',name:'P',tasks:[task],connections:[]}),tasks,getTask:(id:string)=>tasks().find(t=>t.id===id)??null,compressDisplayId:(id:string)=>id,getTaskConnections:()=>({incoming:[],outgoing:[]}),captureActiveProjectOwner:()=>({projectId:activeProjectId(),generation:activeGeneration}),isActiveProjectOwnerCurrent:(owner:{projectId:string|null;generation:number})=>owner.projectId===activeProjectId()&&owner.generation===activeGeneration,setGeneration:(n:number)=>{activeGeneration=n;}};
 const operations={deleteTask:vi.fn(),hasChildren:vi.fn(()=>false),addChildTask:vi.fn(),archiveTask:vi.fn(),parkTask:vi.fn(),handleAttachmentError:vi.fn(),handleTaskDetailPersistError:vi.fn()};
 const diagram={diagramInstance:null,error:signal<string|null>(null),isInitialized:false,updateDiagram:vi.fn()}; const ref={destroy:vi.fn()};
 const effects={createCenterCommandEffect:()=>ref,createConnectionsEffect:()=>ref,createExternalSourceLinksEffect:()=>ref,createRelationDisplayEffect:()=>ref,createRetryCommandEffect:()=>ref,createSearchEffect:()=>ref,createSelectionSyncEffect:()=>ref,createTasksEffect:()=>ref,createThemeEffect:()=>ref,scheduleRafDiagramUpdate:vi.fn()};
 const setGeneration=(n:number)=>{activeGeneration=n;};
 return {tasks,activeProjectId,project,operations,diagram,effects,setGeneration};
}

async function mount(){
 const state=configuredModule();
 const def=(FlowDeleteConfirmComponent as unknown as {ɵcmp:{inputs:Record<string,unknown>;outputs:Record<string,string>}}).ɵcmp;
 def.inputs={...def.inputs};def.outputs={...def.outputs};
 for(const name of ['task','keepChildren','hasChildren','isMobile','pending'])def.inputs[name]=[name,1,null];
 for(const name of ['cancel','confirm','keepChildrenChange'])def.outputs[name]=name;
 await TestBed.configureTestingModule({imports:[FlowViewComponent],providers:[
  {provide:UiStateService,useValue:{isMobile:signal(true),isFlowDetailOpen:signal(true),activeView:signal('flow'),markEditing:vi.fn()}},
  {provide:ProjectStateService,useValue:state.project},{provide:LoggerService,useValue:{category:()=>({debug:vi.fn(),info:vi.fn(),warn:vi.fn(),error:vi.fn()})}},
  {provide:FlowDiagramService,useValue:state.diagram},{provide:FlowLogicExportService,useValue:{}},{provide:FlowZoomService,useValue:{}},{provide:FlowSelectionService,useValue:{markDestroyed:vi.fn()}},{provide:FlowLayoutService,useValue:{}},{provide:FlowDragDropService,useValue:{isDropTargetActive:signal(false)}},{provide:FlowTouchService,useValue:{activate:vi.fn(),draggingId:signal(null),uninstallDiagramDragGhostListeners:vi.fn()}},{provide:FlowLinkService,useValue:{activate:vi.fn(),connectionEditorData:signal(null),connectionEditorPos:signal({x:0,y:0}),getConnectionTasks:()=>[],isHintOnlyStartupReadOnly:signal(false),isLinkMode:signal(false),linkActionMenu:signal(null),linkDeleteHint:signal(null),linkSourceTask:signal(null),linkTypeDialog:signal(null)}},{provide:FlowTaskOperationsService,useValue:state.operations},{provide:FlowSwipeGestureService,useValue:{}},{provide:FlowCascadeAssignService,useValue:{dialogData:signal(null)}},{provide:FlowKeyboardService,useValue:{}},{provide:FlowPaletteResizeService,useValue:{}},{provide:FlowBatchDeleteService,useValue:{dialogData:signal(null)}},{provide:FlowSelectModeService,useValue:{isSelectMode:signal(false)}},{provide:FlowMobileDrawerService,useValue:{setupDrawerEffects:()=>[]}},{provide:FlowDiagramEffectsService,useValue:state.effects},{provide:FlowEventRegistrationService,useValue:{}},{provide:FlowViewCleanupService,useValue:{performCleanup:vi.fn()}},{provide:FlowDiagramRetryService,useValue:{getIdleInitHandle:()=>null,hasReachedRetryLimit:signal(false),isRetrying:signal(false),resetState:vi.fn(),scheduleDiagramInit:vi.fn()}},{provide:FlowViewCloudSaveService,useValue:{}}]}).overrideComponent(FlowViewComponent,{set:{imports:[CommonModule,FormsModule,FlowDeleteConfirmComponent],schemas:[NO_ERRORS_SCHEMA]}}).compileComponents();
 const fixture=TestBed.createComponent(FlowViewComponent);fixture.detectChanges();const view=fixture.componentInstance;view.selectedTaskId.set(task.id);fixture.detectChanges();view.deleteTask(task);fixture.detectChanges();return{fixture,view,...state};
}
describe('FlowView delete ownership and retry integration',()=>{afterEach(()=>{TestBed.resetTestingModule();vi.clearAllMocks()});
 it('clears selected/confirmation only after a successful delete retires the task',async()=>{
  const s=await mount();const pending=deferred<boolean>();s.operations.deleteTask.mockReturnValueOnce(pending.promise);const result=s.view.confirmDelete(false);expect(s.view.deleteConfirmTask()).toBe(task);
  s.tasks.set([{...task,stage:null,deletedAt:'2026-12-06T00:00:01Z'}]);s.fixture.detectChanges();pending.resolve(true);await result;s.fixture.detectChanges();expect(s.view.deleteConfirmTask()).toBeNull();expect(s.view.selectedTaskId()).toBeNull();s.fixture.destroy();
 });
 it('keeps confirmation and selected task after a false delete for retry',async()=>{
  const s=await mount();s.operations.deleteTask.mockResolvedValueOnce(false);await s.view.confirmDelete(false);s.fixture.detectChanges();expect(s.view.deleteConfirmTask()).toBe(task);expect(s.view.selectedTaskId()).toBe(task.id);expect(s.operations.handleTaskDetailPersistError).toHaveBeenCalledOnce();s.fixture.destroy();
 });
 it('keeps confirmation after a rejected delete so the user can retry',async()=>{
  const s=await mount();s.operations.deleteTask.mockRejectedValueOnce(new Error('storage unavailable'));await s.view.confirmDelete(false);s.fixture.detectChanges();expect(s.view.deleteConfirmTask()).toBe(task);expect(s.view.selectedTaskId()).toBe(task.id);expect(s.operations.handleTaskDetailPersistError).toHaveBeenCalledOnce();s.fixture.destroy();
 });
 it('shows visible pending state in the real modal and re-enables retry after failure',async()=>{
  const s=await mount();const pending=deferred<boolean>();s.operations.deleteTask.mockReturnValueOnce(pending.promise);
  const result=s.view.confirmDelete(false);s.fixture.detectChanges();
  const confirmation=s.fixture.debugElement.query(By.directive(FlowDeleteConfirmComponent)).componentInstance as FlowDeleteConfirmComponent;
  expect(confirmation.pending()).toBe(true);
  expect((s.fixture.nativeElement.querySelector('[data-testid="flow-delete-confirm-submit"]') as HTMLButtonElement).disabled).toBe(true);
  pending.resolve(false);await result;s.fixture.detectChanges();
  expect(confirmation.pending()).toBe(false);
  expect((s.fixture.nativeElement.querySelector('[data-testid="flow-delete-confirm-submit"]') as HTMLButtonElement).disabled).toBe(false);
  expect(s.view.deleteConfirmTask()).toBe(task);s.fixture.destroy();
 });
 it('keeps a reopened confirmation independent from an older pending mutation',async()=>{
  const s=await mount();const older=deferred<boolean>();const newer=deferred<boolean>();s.operations.deleteTask.mockReturnValueOnce(older.promise).mockReturnValueOnce(newer.promise);
  const first=s.view.confirmDelete(false);s.view.cancelDeleteConfirm();s.fixture.detectChanges();s.view.deleteTask(task);s.fixture.detectChanges();
  expect(s.view.isDeletePending()).toBe(false);
  const second=s.view.confirmDelete(false);s.fixture.detectChanges();expect(s.view.isDeletePending()).toBe(true);
  older.resolve(true);await first;s.fixture.detectChanges();expect(s.view.isDeletePending()).toBe(true);expect(s.view.deleteConfirmTask()).toBe(task);
  newer.resolve(true);await second;s.fixture.detectChanges();expect(s.view.isDeletePending()).toBe(false);s.fixture.destroy();
 });
 it('does not publish a stale failure into a cancelled and reopened confirmation',async()=>{
  const s=await mount();const pending=deferred<boolean>();s.operations.deleteTask.mockReturnValueOnce(pending.promise);
  const result=s.view.confirmDelete(false);s.view.cancelDeleteConfirm();s.view.deleteTask(task);
  pending.resolve(false);await result;s.fixture.detectChanges();
  expect(s.operations.handleTaskDetailPersistError).not.toHaveBeenCalled();
  expect(s.view.deleteConfirmTask()).toBe(task);s.fixture.destroy();
 });
 it('does not publish failure or diagram work after the view is destroyed',async()=>{
  const s=await mount();const pending=deferred<boolean>();s.operations.deleteTask.mockReturnValueOnce(pending.promise);
  const result=s.view.confirmDelete(false);s.fixture.destroy();pending.resolve(false);await result;
  expect(s.operations.handleTaskDetailPersistError).not.toHaveBeenCalled();expect(s.diagram.updateDiagram).not.toHaveBeenCalled();
 });
 it('renders two explicit mobile child actions and routes the chosen one once',async()=>{
  const s=await mount();s.operations.hasChildren.mockReturnValue(true);s.operations.deleteTask.mockResolvedValue(true);s.view.cancelDeleteConfirm();s.fixture.detectChanges();s.view.deleteTask(task);s.fixture.detectChanges();
  const childDialog=s.fixture.debugElement.query(By.directive(FlowDeleteConfirmComponent)).componentInstance as FlowDeleteConfirmComponent;
  expect(childDialog.isMobile()).toBe(true);expect(childDialog.hasChildren()).toBe(true);
  expect(s.fixture.nativeElement.querySelector('[data-testid="flow-delete-confirm-children"]')).not.toBeNull();
  expect(s.fixture.nativeElement.querySelector('[data-testid="flow-delete-confirm-keep-children"]')).not.toBeNull();
  expect(s.fixture.nativeElement.querySelector('input[type="checkbox"]')).toBeNull();
  (s.fixture.nativeElement.querySelector('[data-testid="flow-delete-confirm-keep-children"]') as HTMLButtonElement).click();
  await s.fixture.whenStable();s.fixture.detectChanges();
  expect(s.operations.deleteTask).toHaveBeenCalledExactlyOnceWith(task.id,true);s.fixture.destroy();
 });
 it('does not let a cancelled pending delete clear a newer confirmation',async()=>{
  const s=await mount();const pending=deferred<boolean>();s.operations.deleteTask.mockReturnValueOnce(pending.promise);const result=s.view.confirmDelete(false);s.view.cancelDeleteConfirm();s.fixture.detectChanges();s.view.deleteTask(task);s.fixture.detectChanges();pending.resolve(true);await result;s.fixture.detectChanges();expect(s.view.deleteConfirmTask()).toBe(task);expect(s.view.selectedTaskId()).toBe(task.id);s.fixture.destroy();
 });
 it('clears stale selection when the canonical task disappears instead of remaining as a tombstone',async()=>{
  const s=await mount();const pending=deferred<boolean>();s.operations.deleteTask.mockReturnValueOnce(pending.promise);const result=s.view.confirmDelete(false);
  s.tasks.set([]);s.fixture.detectChanges();pending.resolve(true);await result;s.fixture.detectChanges();expect(s.view.deleteConfirmTask()).toBeNull();expect(s.view.selectedTaskId()).toBeNull();s.fixture.destroy();
 });
 it('does not issue duplicate mutators while deletion is pending',async()=>{
  const s=await mount();const pending=deferred<boolean>();s.operations.deleteTask.mockReturnValue(pending.promise);const first=s.view.confirmDelete(false);const second=s.view.confirmDelete(false);expect(s.operations.deleteTask).toHaveBeenCalledTimes(1);pending.resolve(true);await Promise.all([first,second]);s.fixture.destroy();
 });
 it('retires the pending delete after an A-B-A return to its original task incarnation',async()=>{
  const s=await mount();const pending=deferred<boolean>();s.operations.deleteTask.mockReturnValueOnce(pending.promise);const result=s.view.confirmDelete(false);
  s.activeProjectId.set('b');s.fixture.detectChanges();s.view.deleteTask(task);s.fixture.detectChanges();s.tasks.set([]);s.activeProjectId.set('p');s.fixture.detectChanges();s.tasks.set([task]);s.view.selectedTaskId.set(task.id);s.fixture.detectChanges();s.view.deleteTask(task);s.fixture.detectChanges();pending.resolve(true);await result;s.fixture.detectChanges();
  expect(s.view.deleteConfirmTask()).not.toBeNull();expect(s.view.selectedTaskId()).toBe(task.id);s.fixture.destroy();
 });
});
