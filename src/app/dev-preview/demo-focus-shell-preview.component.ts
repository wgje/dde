import { ChangeDetectionStrategy, Component, Injectable, Input, OnChanges, inject, signal } from '@angular/core';
import { FocusSessionTriggerComponent } from '../features/focus/components/focus-session-trigger.component';
import { GateOverlayComponent } from '../features/focus/components/gate/gate-overlay.component';
import { LoginModalComponent } from '../shared/modals/login-modal.component';
import { GateService } from '../../services/gate.service';
import { StrataService } from '../../services/strata.service';
import { SpeechToTextService } from '../../services/speech-to-text.service';
import { BlackBoxService } from '../../services/black-box.service';
import { ToastService } from '../../services/toast.service';
import { LoggerService } from '../../services/logger.service';
import { FullRecoveryDownloadService } from '../../services/full-recovery-download.service';
import { AuthService } from '../../services/auth.service';
import { DynamicModalService } from '../../services/dynamic-modal.service';
import { ModalService } from '../../services/modal.service';
import { UI_CONFIG } from '../../config';
@Injectable()
class FocusShellMemory {
 readonly active=signal(true);readonly completed=signal(false);readonly message=signal('');
 readonly progress=signal({current:1,total:3});readonly cardAnimation=signal('idle');readonly impactTick=signal(0);
 readonly currentEntry=signal({id:crypto.randomUUID(),content:'把昨天留下的想法整理成今天的一步。',createdAt:'2026-11-27T08:00:00.000Z'});
 readonly isActive=this.active;readonly showCompletionMessage=this.completed;
 readonly sessionExpired=signal(true);readonly currentUserId=signal<string|null>(null);
 readonly authModalOpen=signal(false);readonly loginEvents=signal('');openLoginCalls=0;
 markLoginSubmitted=()=>{this.loginEvents.set('已提交（预览不认证）');};
 markAsRead=()=>this.message.set('虚拟想法已标记已读');markAsCompleted=()=>{this.active.set(false);this.completed.set(true);this.message.set('虚拟想法已完成');};
 notifyAnimationStarted=()=>{};onEnteringComplete=()=>{};onHeaveReadComplete=()=>{};onHeavyDropComplete=()=>{};onSettlingComplete=()=>{};
}
const RECOVERY_EXPORT_RESULT_MESSAGE='恢复包已导出（预览不写入文件）';
const RAW_EVIDENCE_EXPORT_RESULT_MESSAGE='原始证据已导出（仅供检查，不能直接恢复）';

/** Memory-only exporter: records bounded completion feedback without files, storage or network. */
@Injectable()
export class FocusShellRecoveryExportStub {
 readonly exporting=signal(false);readonly rawEvidenceAvailable=signal(false);calls=0;rawCalls=0;
 private readonly memory=inject(FocusShellMemory);
 async exportRawEvidence():Promise<void>{
  if(this.exporting())return;
  this.rawCalls+=1;this.exporting.set(true);
  try{await Promise.resolve();this.memory.message.set(RAW_EVIDENCE_EXPORT_RESULT_MESSAGE);}finally{this.exporting.set(false);}
 }
 async export():Promise<void>{
  if(this.exporting())return;
  this.calls+=1;this.exporting.set(true);
  try{await Promise.resolve();this.memory.message.set(RECOVERY_EXPORT_RESULT_MESSAGE);}finally{this.exporting.set(false);}
 }
}
@Component({selector:'app-demo-focus-shell-preview',standalone:true,changeDetection:ChangeDetectionStrategy.OnPush,
 imports:[FocusSessionTriggerComponent,GateOverlayComponent,LoginModalComponent],providers:[FocusShellMemory,FocusShellRecoveryExportStub,
 {provide:GateService,useExisting:FocusShellMemory},{provide:FullRecoveryDownloadService,useExisting:FocusShellRecoveryExportStub},
 {provide:AuthService,useExisting:FocusShellMemory},
 {provide:DynamicModalService,useFactory:(memory:FocusShellMemory)=>({stackDepth:()=>memory.authModalOpen()?1:0}),deps:[FocusShellMemory]},
 {provide:ModalService,useFactory:(memory:FocusShellMemory)=>({show:(type:string)=>{if(type==='login'){memory.openLoginCalls+=1;memory.authModalOpen.set(true);}},stackDepth:()=>memory.authModalOpen()?1:0}),deps:[FocusShellMemory]},
 {provide:StrataService,useValue:{layers:()=>[{date:'2026-11-26'},{date:'2026-11-25'}]}},
 {provide:SpeechToTextService,useFactory:()=>({isRecording:signal(false),isTranscribing:signal(false),isSupported:()=>false,cancelRecording:()=>{}})},
 {provide:BlackBoxService,useValue:{createDurably:async()=>({ok:true})}},
 {provide:ToastService,useValue:{success:()=>{},error:()=>{}}},{provide:LoggerService,useValue:{debug:()=>{},info:()=>{},warn:()=>{},error:()=>{}}}],
 template:`<section class="focus-shell-preview" aria-label="Focus 外壳演示">
 @if(state==='trigger'){<app-focus-session-trigger [dispatchGlobalEvent]="false" (toggleRequested)="toggle()" /><p role="status">{{memory.message()}}</p>}
 @else{
  <app-gate-overlay [lockBodyScroll]="false" />
  @if(!isGateExportState){<p class="result" role="status">{{memory.message()}}</p>}
 }
 </section>
 @if(isGateExportState){<p class="result gate-export-result" role="status" [hidden]="!memory.message()">{{memory.message()}}</p>}
 @if(state!=='trigger'&&memory.authModalOpen()){<div class="focus-shell-auth-layer" style="position:fixed;inset:0;display:flex;align-items:center;justify-content:center" [style.z-index]="authModalZ"><app-login-modal (close)="memory.authModalOpen.set(false)" (login)="memory.markLoginSubmitted()" (signup)="memory.markLoginSubmitted()" (resetPassword)="memory.markLoginSubmitted()" (localMode)="memory.markLoginSubmitted()" /></div>}`,styles:[`:host{display:block}.focus-shell-preview{position:relative;transform:translateZ(0);min-height:900px;overflow:hidden;border-radius:16px;background:#09090b;color:#f8fafc;padding:16px}.focus-shell-auth-layer{position:fixed;inset:0}.result{position:relative;z-index:10000}.gate-export-result{position:fixed;left:50%;bottom:max(18px,env(safe-area-inset-bottom));z-index:10001;max-width:calc(100vw - 32px);margin:0;padding:10px 14px;transform:translateX(-50%);border:1px solid rgba(255,255,255,.22);border-radius:999px;background:rgba(9,9,11,.92);color:#f8fafc;font-size:.875rem;line-height:1.4;text-align:center;pointer-events:none;box-shadow:0 12px 32px rgba(0,0,0,.35)}.gate-export-result[hidden]{display:none}`],
})
export class DemoFocusShellPreviewComponent implements OnChanges{
 @Input() state='gate-overlay';readonly memory=inject(FocusShellMemory);readonly recoveryExport=inject(FocusShellRecoveryExportStub);readonly authModalZ=UI_CONFIG.AUTH_MODAL_Z_INDEX;
 ngOnChanges():void{
  this.memory.sessionExpired.set(this.state==='gate-auth-modal-before'||this.state==='gate-auth-modal-result');
  this.memory.currentUserId.set(this.state==='gate-auth-modal-before'||this.state==='gate-auth-modal-result'?null:'preview-user');
  this.memory.authModalOpen.set(this.state==='gate-auth-modal-result');
  this.memory.openLoginCalls=0;
  this.memory.active.set(this.state!=='gate-complete');
  this.memory.completed.set(this.state==='gate-complete');
  this.recoveryExport.rawEvidenceAvailable.set(this.state==='gate-raw-evidence-before'||this.state==='gate-raw-evidence-result');
  if(this.state==='gate-raw-evidence-result')this.memory.message.set(RAW_EVIDENCE_EXPORT_RESULT_MESSAGE);
  if(this.state==='gate-recovery-export-result')this.memory.message.set(RECOVERY_EXPORT_RESULT_MESSAGE);
 }
 get isGateExportState():boolean{return this.state==='gate-recovery-export-before'||this.state==='gate-recovery-export-result'||this.state==='gate-raw-evidence-before'||this.state==='gate-raw-evidence-result';}
 toggle():void{this.memory.message.set(this.memory.message() ? '已退出虚拟专注模式' : '已进入虚拟专注模式');}
}
