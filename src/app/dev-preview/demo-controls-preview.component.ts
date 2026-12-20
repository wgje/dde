import { AfterViewInit, Injectable, ChangeDetectionStrategy, Component, Input, ViewChild, inject, signal } from '@angular/core';
import { LoginModalComponent } from '../shared/modals/login-modal.component';
import { ResetPasswordComponent } from '../shared/components/reset-password.component';
import { Router } from '@angular/router';
import { AuthPasswordRecoveryService } from '../../services/auth-password-recovery.service';
import { NewProjectModalComponent } from '../shared/modals/new-project-modal.component';
import { DeleteConfirmModalComponent } from '../shared/modals/delete-confirm-modal.component';
import { ConfigHelpModalComponent } from '../shared/modals/config-help-modal.component';
import { GateActionsComponent } from '../features/focus/components/gate/gate-actions.component';
import { GateService } from '../../services/gate.service';
import { SpeechToTextService } from '../../services/speech-to-text.service';
import { BlackBoxService } from '../../services/black-box.service';
import { ToastService } from '../../services/toast.service';
import { LoggerService } from '../../services/logger.service';

@Injectable()
class DemoControlMemory { readonly action=signal(''); }
import { MODAL_DATA, MODAL_REF } from '../../services/dynamic-modal.service';

@Component({ selector:'app-demo-controls-preview',standalone:true,changeDetection:ChangeDetectionStrategy.OnPush,
  imports:[LoginModalComponent,ResetPasswordComponent,NewProjectModalComponent,DeleteConfirmModalComponent,ConfigHelpModalComponent,GateActionsComponent],
  providers:[DemoControlMemory,
    {provide:AuthPasswordRecoveryService,useFactory:()=>{const memory=inject(DemoControlMemory);return {prepareFromCurrentUrl:async()=>true,completePasswordReset:async()=>{memory.action.set('虚拟密码表单已提交');},dispose:async()=>{}};}},
    {provide:Router,useFactory:()=>{const memory=inject(DemoControlMemory);return {navigate:async()=>{memory.action.set('已返回虚拟登录入口');return true;}};}},
    {provide:GateService,useFactory:()=>{const memory=inject(DemoControlMemory);return {cardAnimation:signal('idle'),markAsRead:()=>memory.action.set('已标记已读'),markAsCompleted:()=>memory.action.set('已标记完成')};}},
    {provide:SpeechToTextService,useFactory:()=>({isRecording:signal(false),isTranscribing:signal(false),isSupported:()=>false,cancelRecording:()=>{}})},
    {provide:BlackBoxService,useFactory:()=>{const memory=inject(DemoControlMemory);return {createDurably:async()=>{memory.action.set('已记录虚拟想法');return {ok:true};}};}},
    {provide:ToastService,useValue:{success:()=>{},error:()=>{}}},
    {provide:LoggerService,useValue:{info:()=>{},warn:()=>{},error:()=>{},debug:()=>{}}},
    {provide:MODAL_DATA,useValue:null},{provide:MODAL_REF,useValue:null}],
  template:`<section class="control-preview" aria-label="共享控件演示">
    @if(!result()) {
      @switch(state) {
        @case('login-ready') { <app-login-modal (login)="result.set('登录已完成')" (close)="result.set('登录已关闭')" /> }
        @case('signup-ready') { <app-login-modal (signup)="result.set('虚拟注册表单已提交')" (close)="result.set('登录已关闭')" /> }
        @case('reset-email') { <app-login-modal (resetPassword)="result.set('虚拟重置邮件表单已提交')" (close)="result.set('登录已关闭')" /> }
        @case('reset-password') { <app-reset-password /> }
        @case('project-create') { <app-new-project-modal (confirm)="created($event)" (close)="result.set('已取消创建')" /> }
        @case('delete-confirm') { <app-delete-confirm-modal title="删除虚拟任务" message="确认删除这条演示任务吗？" itemName="准备一次清楚的演示" warning="这只影响当前预览，刷新即可恢复" (confirm)="result.set('虚拟任务已删除')" (close)="result.set('已取消删除')" /> }
        @case('gate-actions') { <app-gate-actions /><p role="status">{{ gateMemory.action() }}</p> }
        @case('gate-quick-input') { <app-gate-actions /><p role="status">{{ gateMemory.action() }}</p> }
        @case('gate-transcription') { <app-gate-actions /><p role="status">{{ gateMemory.action() }}</p> }
        @case('config-help') { <app-config-help-modal (close)="result.set('配置说明已关闭')" /> }
      }
    } @else { <p role="status" data-testid="demo-control-result">{{ result() }}</p> }
  </section>`,
  styles:[`:host{display:block}.control-preview{position:relative;transform:translateZ(0);min-height:650px;overflow:hidden;background:var(--theme-bg,#f8fafc);border-radius:16px;padding:16px}`],
})
export class DemoControlsPreviewComponent implements AfterViewInit {
  private currentState='project-create';
  private fixtureSyncQueued = false;
  @Input() set state(value:string){this.currentState=value;this.result.set(value==='login-complete'?'登录已完成':'');this.queueStateFixtureSync();}
  get state():string{return this.currentState;}
  @ViewChild(LoginModalComponent) private login?:LoginModalComponent;
  @ViewChild(NewProjectModalComponent) private newProject?:NewProjectModalComponent;
  @ViewChild(GateActionsComponent) private gateActions?:GateActionsComponent;
  readonly gateMemory=inject(DemoControlMemory);
  readonly result=signal('');
  ngAfterViewInit():void { queueMicrotask(()=>{this.login?.email.set('preview@example.test');this.login?.password.set('preview-only-password');this.newProject?.projectName.set('今天的演示项目');this.newProject?.projectDescription.set('虚拟项目，可以放心试一试。');}); this.queueStateFixtureSync(); }
  created(project:{name:string;description:string}):void {this.result.set(`已创建虚拟项目：${project.name}`);}

  private queueStateFixtureSync(): void {
    if (this.fixtureSyncQueued) return;
    this.fixtureSyncQueued = true;
    queueMicrotask(() => {
      this.fixtureSyncQueued = false;
      this.applyStateFixture();
    });
  }

  private applyStateFixture(): void {
    if (this.login) {
      this.login.isSignupMode.set(this.currentState === 'signup-ready');
      this.login.isResetPasswordMode.set(this.currentState === 'reset-email');
    }
    const gate = this.gateActions;
    if (!gate) return;
    if (this.currentState === 'gate-quick-input') {
      gate.pendingTranscription.set('');
      gate.editableTranscription = '';
      gate.quickInputText.set('');
      gate.quickCaptureOpen.set(true);
      gate.manualQuickCaptureFallback.set(true);
      return;
    }
    if (this.currentState === 'gate-transcription') {
      gate.quickInputText.set('');
      gate.pendingTranscription.set('这是待确认的虚拟转写内容。');
      gate.editableTranscription = '这是待确认的虚拟转写内容。';
      gate.manualQuickCaptureFallback.set(false);
      gate.quickCaptureOpen.set(true);
      return;
    }
    if (this.currentState === 'gate-actions') {
      gate.pendingTranscription.set('');
      gate.editableTranscription = '';
      gate.quickInputText.set('');
      gate.quickCaptureOpen.set(false);
      gate.manualQuickCaptureFallback.set(false);
    }
  }
}
