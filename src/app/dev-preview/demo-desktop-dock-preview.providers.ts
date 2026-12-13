import { Injectable, computed, signal, type Provider } from '@angular/core';
import { DockEngineService } from '../../services/dock-engine.service';
import { UiStateService } from '../../services/ui-state.service';
import { ProjectStore } from '../core/state/stores';
import { AuthService } from '../../services/auth.service';
import { LoggerService } from '../../services/logger.service';
import { ExternalSourceLinkService } from '../core/external-sources/external-source-link.service';
import { SiyuanPreviewService } from '../core/external-sources/siyuan/siyuan-preview.service';
import type { DockEntry, DockPendingDecisionEntry } from '../../models/parking-dock';

function entry(title: string, order: number, main = false): DockEntry {
  return { taskId:crypto.randomUUID(), title, sourceProjectId:null, status:main ? 'focusing' : 'pending_start',
    load:main ? 'high' : 'low', expectedMinutes:25, waitMinutes:null, waitStartedAt:null,
    lane:order < 3 ? 'combo-select' : 'backup', zoneSource:'manual', isMain:main, dockedOrder:order,
    sourceKind:'dock-created', detail:'这是虚拟任务，操作只影响当前预览。', systemSelected:false, recommendedScore:null };
}

@Injectable()
export class DemoDesktopDockMemory {
  readonly tick = signal(0);
  readonly entries = signal<DockEntry[]>([]);
  readonly focusMode = signal(true);
  readonly focusTransition = signal(null);
  readonly focusScrimOn = signal(false);
  readonly highlightedIds = signal(new Set<string>());
  readonly lastRadarInsertedTaskId = signal<string | null>(null);
  readonly lastRadarEvictedTaskId = signal<string | null>(null);
  readonly pendingRadarEviction = signal<string | null>(null);
  readonly pendingDecisionEntries = signal<DockPendingDecisionEntry[]>([]);
  readonly isFocusTransitionBlocking = signal(false);
  readonly orderedDockEntries = computed(() => this.entries());
  readonly focusingEntry = computed(() => this.entries().find(entry => entry.status === 'focusing') ?? null);
  readonly consoleOrder = signal<string[]>([]);
  readonly consoleVisibleEntries = computed(() => {
    const entries=this.entries().filter(entry => entry.lane === 'combo-select' && entry.status !== 'suspended_waiting' && entry.status !== 'wait_finished' && entry.status !== 'completed');
    return entries.sort((a,b)=>(a.status==='focusing'?-1:b.status==='focusing'?1:0) || this.consoleOrder().indexOf(a.taskId)-this.consoleOrder().indexOf(b.taskId)).slice(0,4);
  });
  readonly consoleEntries = this.consoleVisibleEntries;
  readonly comboSelectEntries = computed(() => this.entries().filter(entry => entry.lane === 'combo-select' && !entry.isMain));
  readonly backupEntries = computed(() => this.entries().filter(entry => entry.lane === 'backup'));
  reset(state: string): void {
    const entries = [entry('写下今天的重点',0,true), entry('检查说明文档',1), entry('整理任务关系',2), entry('准备下一次演示',3),entry('等待构建完成',4)];
    entries[4] = {...entries[4],status:'suspended_waiting',waitMinutes:15,waitStartedAt:new Date().toISOString()};
    if (state === 'radar-stars' || state === 'radar-stars-preview' || state === 'radar-stars-elapsed') {
      entries.splice(1,entries.length-1);
      [0,2,8,20,45,120].forEach((minutes,index) => entries.push({...entry(['构建已完成','等待测试结果','等待文件导出','等待评审反馈','等待数据准备','等待远端同步'][index],index+1),status:minutes===0?'wait_finished':'suspended_waiting',waitMinutes:minutes||1,waitStartedAt:new Date(Date.now()-(state==='radar-stars-elapsed'?10*60_000:0)).toISOString()}));
      ['整理会议记录','补齐边界用例','检查任务关系','准备演示材料','确认发布范围','回顾本周进度'].forEach((title,index)=>entries.push(entry(title,index+7)));
    }
    if(state === 'waiting') entries[4] = {...entries[4],status:'suspended_waiting',waitMinutes:10,waitStartedAt:new Date().toISOString()};
    if(state === 'planner') entries[0] = {...entries[0],expectedMinutes:null};
    if(state === 'low-load') entries[0] = {...entries[0],load:'low'};
    if(state === 'no-detail') entries[0] = {...entries[0],detail:''};
    if(state === 'radar-dense' || state === 'radar-overflow') {
      for (let i = 5; i < 65; i++) {
        const isWaiting = i % 2 === 1;
        entries.push({
          ...entry(`任务 ${i} · 核对移动端离线编辑和恢复连接后的任务状态`, i),
          lane: isWaiting ? 'combo-select' : 'backup',
          status: isWaiting ? 'suspended_waiting' : 'pending_start',
          waitMinutes: isWaiting ? i * 2 : null,
          waitStartedAt: isWaiting ? new Date().toISOString() : null,
        });
      }
      entries[3] = {...entries[3],status:'wait_finished'};
      entries[4] = {...entries[4],status:'suspended_waiting',waitMinutes:15,waitStartedAt:new Date().toISOString()};
    }
    if(state === 'radar-groups') this.pendingDecisionEntries.set(entries.slice(1,4).map((entry,index)=>({taskId:entry.taskId,title:entry.title,
      group:(['homologous-advancement','cognitive-downgrade','asynchronous-boot'] as const)[index],lane:entry.lane,load:entry.load,expectedMinutes:entry.expectedMinutes,recommendedScore:1})));
    else this.pendingDecisionEntries.set([]);
    if(['transition-full','transition-result','wait-resumed','suspend-result','wait-arrivals'].includes(state)){
      entries.splice(0,entries.length,entry('写下今天的重点',0,true),entry('检查说明文档',1),entry('整理任务关系',2),{...entry('准备下一次演示',3),lane:'combo-select'},entry('确认发布范围',4),entry('回顾本周进度',5));
      if(state==='wait-arrivals'){
        for(const [index,seconds] of [2,4,10,12,20,23,40,60].entries())entries.push({...entry(`等待结果 ${index+1}`,index+6),status:'suspended_waiting',waitMinutes:1,waitStartedAt:new Date(Date.now()-60_000+seconds*1000).toISOString()});
      }
      if(state==='transition-result'||state==='wait-resumed'){
        entries[0]={...entries[0],status:'stalled'};
        entries[3]={...entries[3],lane:'backup'};
        entries[4]={...entries[4],lane:'combo-select',status:'focusing'};
      }
      if(state==='suspend-result'){
        entries[0]={...entries[0],status:'suspended_waiting',waitMinutes:10,waitStartedAt:new Date().toISOString()};
        entries[1]={...entries[1],status:'focusing'};
      }
    }
    this.entries.set(entries); this.consoleOrder.set(entries.map(item=>item.taskId)); this.lastRadarInsertedTaskId.set(null); this.pendingRadarEviction.set(null);
  }
  patch(id: string, fields: Partial<DockEntry>): Promise<boolean> { this.entries.update(entries => entries.map(entry => entry.taskId === id ? {...entry,...fields} : entry)); return Promise.resolve(true); }
  toggleLoad(id:string,direction:'up'|'down'): void { void this.patch(id,{load:direction === 'up' ? 'high':'low'}); }
  setExpectedTime(id:string,expectedMinutes:number|null): Promise<boolean> { return this.patch(id,{expectedMinutes}); }
  setWaitTime(id:string,waitMinutes:number|null): Promise<boolean> { return this.patch(id,{waitMinutes}); }
  restoreRadarWait(id:string,wait:{waitMinutes:number;waitStartedAt:string;status:'suspended_waiting'|'wait_finished'},previousFocusId:string|null):Promise<boolean>{
    if(this.focusingEntry()?.taskId!==id)return Promise.resolve(false);
    this.entries.update(entries=>entries.map(item=>item.taskId===id?{...item,...wait,status:Date.parse(wait.waitStartedAt)+wait.waitMinutes*60_000>Date.now()?'suspended_waiting':'wait_finished'}:item));
    if(previousFocusId)this.insertToConsoleFromRadar(previousFocusId);
    return Promise.resolve(true);
  }
  completeTask(id:string): void { this.entries.update(entries => entries.filter(entry => entry.taskId !== id)); const next=this.consoleVisibleEntries()[0]; if(next) this.setMainTask(next.taskId); }
  suspendTask(id:string,minutes:number): void { void this.patch(id,{status:'suspended_waiting',waitMinutes:minutes,waitStartedAt:new Date().toISOString()}); const next=this.consoleVisibleEntries()[0]; if(next)this.insertToConsoleFromRadar(next.taskId); }
  setMainTask(id:string): void { this.entries.update(entries => entries.map(entry => ({...entry,isMain:entry.taskId === id,status:entry.taskId === id ? 'focusing':entry.status === 'focusing' ? 'pending_start':entry.status}))); }
  switchToTask(id:string): Promise<boolean> { this.insertToConsoleFromRadar(id); return Promise.resolve(true); }
  insertToConsoleFromRadar(id:string): void {
    const visible=this.consoleVisibleEntries();
    const old=this.focusingEntry();
    const evicted=!visible.some(item=>item.taskId===id)&&visible.length>=4 ? [...visible].reverse().find(item=>!item.isMain&&item.taskId!==old?.taskId) : null;
    this.consoleOrder.set([id,...visible.filter(item=>item.taskId!==id&&item.taskId!==evicted?.taskId).map(item=>item.taskId)]);
    this.entries.update(entries=>entries.map(item=>item.taskId===id ? {...item,lane:'combo-select',status:'focusing',waitMinutes:null,waitStartedAt:null} : item.status==='focusing' ? {...item,status:'stalled'} : item));
    if(evicted){void this.patch(evicted.taskId,{lane:'backup',status:'pending_start'});this.lastRadarEvictedTaskId.set(evicted.taskId);}
    this.lastRadarInsertedTaskId.set(id);
  }
  flushRadarEviction(): void { this.pendingRadarEviction.set(null); }
}

export const DEMO_DESKTOP_DOCK_PROVIDERS: Provider[] = [
  DemoDesktopDockMemory, {provide:DockEngineService,useExisting:DemoDesktopDockMemory},
  {provide:UiStateService,useValue:{isMobile:()=>false}},
  {provide:ProjectStore,useFactory:()=>({projects:signal([])})},
  {provide:AuthService,useValue:{currentUserId:()=>null}},
  {provide:ExternalSourceLinkService,useFactory:()=>({links:signal([]),activeLinksForTask:()=>[]})},
  {provide:SiyuanPreviewService,useValue:{preview:()=>Promise.resolve({status:'cache-only'})}},
  {provide:LoggerService,useFactory:()=>{const logger={debug:()=>{},warn:()=>{},info:()=>{},error:()=>{},category:()=>logger};return logger;}},
];
