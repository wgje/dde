import { TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DemoDesktopDockPreviewComponent } from './demo-desktop-dock-preview.component';
import { KnowledgeAnchorComponent } from '../shared/components/knowledge-anchor/knowledge-anchor.component';
import { DockConsoleStackComponent } from '../features/parking/components/dock-console-stack.component';
import { DockRadarZoneComponent } from '../features/parking/components/dock-radar-zone.component';
import { DockFocusSceneComponent } from '../features/parking/components/dock-focus-scene.component';
import { DockPlannerQuickEditPanelComponent } from '../features/parking/components/dock-planner-quick-edit-panel.component';
import { PerformanceTierService } from '../../services/performance-tier.service';
describe('desktop Dock real component memory preview',()=>{
  afterEach(()=>{TestBed.resetTestingModule();vi.restoreAllMocks();});
  async function render(state='console'){
    const definition = (KnowledgeAnchorComponent as unknown as { ɵcmp: { inputs: Record<string, unknown> } }).ɵcmp;
    definition.inputs = { ...definition.inputs };
    for (const name of ['taskId','isMobile','editable','compact','manageable','previewMode']) definition.inputs[name] = [name,1,null];
    await TestBed.configureTestingModule({imports:[DemoDesktopDockPreviewComponent],providers:[
      // Keep the real scene while excluding the continuous FPS sampler from fixture stability.
      {provide:PerformanceTierService,useValue:{startMeasuring:vi.fn(),stopMeasuring:vi.fn()}},
    ]}).compileComponents();
    const view=TestBed.createComponent(DemoDesktopDockPreviewComponent);view.componentRef.setInput('state',state);view.detectChanges();await view.whenStable();view.detectChanges();return view;
  }
  it.each(['console','main','backup','waiting','planner','planner-complete','low-load','no-detail','wait-presets','radar-preview','radar-panorama','radar-overflow','radar-dense','radar-groups','radar-stars','radar-stars-preview','radar-stars-elapsed','transition-full','transition-result','wait-arrivals','wait-resumed','suspend-result'])('renders real desktop components for %s',async state=>{
    const view=await render(state);try{
      expect(view.debugElement.query(By.directive(DockConsoleStackComponent))).not.toBeNull();
      expect(view.debugElement.query(By.directive(DockRadarZoneComponent))).not.toBeNull();
      expect(view.debugElement.query(By.directive(DockFocusSceneComponent))).not.toBeNull();
      expect(view.nativeElement.querySelector('.console-stage.active')).not.toBeNull();
      if(state==='planner' || state==='planner-complete') expect(view.debugElement.query(By.directive(DockPlannerQuickEditPanelComponent))).not.toBeNull();
    }finally{view.destroy();}
  });
  it('lets the open wait menu escape the current card and restores clipping after selection', async () => {
    const view = await render('wait-presets');
    try {
      const card = view.nativeElement.querySelector('.console-card.is-focus') as HTMLElement;
      const preset = card.querySelector('[data-testid=dock-v3-wait-preset]') as HTMLButtonElement;
      const entryId = view.componentInstance.memory.focusingEntry()?.taskId;
      expect(entryId).toBeDefined();
      expect(card.classList.contains('has-open-wait-menu')).toBe(true);
      preset.click();
      view.detectChanges();
      const entry = view.componentInstance.memory.entries().find(item => item.taskId === entryId);
      expect(entry?.status).toBe('suspended_waiting');
      expect(entry?.waitMinutes).toBe(5);
      expect(view.nativeElement.querySelector('.has-open-wait-menu')).toBeNull();
    } finally {
      view.destroy();
    }
  });

  it('real console complete/wait/load callbacks update local entries without browser storage',async()=>{
    const write=vi.spyOn(Storage.prototype,'setItem');const view=await render();try{
      const console=view.debugElement.query(By.directive(DockConsoleStackComponent)).componentInstance as DockConsoleStackComponent;
      const memory=view.componentInstance.memory;const first=memory.entries()[0].taskId;
      console.setLoad(first,'low');expect(memory.entries()[0].load).toBe('low');
      console.onWait(first,10);expect(memory.entries().find(entry=>entry.taskId===first)?.status).toBe('suspended_waiting');
      expect(write).not.toHaveBeenCalled();
    }finally{view.destroy();}
  });
  it('real planner presets persist only to scoped entry fields',async()=>{
    const write=vi.spyOn(Storage.prototype,'setItem');const view=await render('planner');try{
      const id=view.componentInstance.memory.entries()[0].taskId;
      view.nativeElement.querySelector('[data-testid="dock-v3-planner-expected"]').click();view.detectChanges();
      expect(view.componentInstance.memory.entries().find(entry=>entry.taskId===id)?.expectedMinutes).toBe(15);
      const selected = view.nativeElement.querySelectorAll('[data-testid="dock-v3-planner-expected"][aria-pressed="true"]');
      expect(selected).toHaveLength(1);
      expect(selected[0]).toBe(view.nativeElement.querySelector('[data-testid="dock-v3-planner-expected"]'));
      expect(write).not.toHaveBeenCalled();
    }finally{view.destroy();}
  });
  it('real complete callback removes the task and promotes the next local card',async()=>{
    const view=await render();try{
      const console=view.debugElement.query(By.directive(DockConsoleStackComponent)).componentInstance as DockConsoleStackComponent;
      const first=view.componentInstance.memory.entries()[0].taskId;
      console.onComplete(first);
      expect(view.componentInstance.memory.entries().some(entry=>entry.taskId===first)).toBe(false);
      expect(view.componentInstance.memory.focusingEntry()).not.toBeNull();
    }finally{view.destroy();}
  });
  it('radar preview edits and promotion callbacks update local entries',async()=>{
    const view=await render();try{
      const radar=view.debugElement.query(By.directive(DockRadarZoneComponent)).componentInstance as DockRadarZoneComponent;
      const memory=view.componentInstance.memory;const id=memory.backupEntries()[0].taskId;
      radar.openTaskPreview(id);view.detectChanges();radar.togglePreviewLoad();
      expect(memory.entries().find(entry=>entry.taskId===id)?.load).toBe('high');
      const minutes = Array.from(view.nativeElement.querySelectorAll('.radar-preview-edit input')) as HTMLInputElement[];
      expect(minutes).toHaveLength(2);
      expect(minutes.every(input => input.classList.contains('nf-outlined-field-control'))).toBe(true);
      expect(minutes.map(input => input.closest('label')?.querySelector('.radar-number-unit')?.textContent?.trim())).toEqual(['分钟', '分钟']);
      const input=document.createElement('input');input.value='42';
      const event=new Event('change');Object.defineProperty(event,'target',{value:input});
      radar.commitPreviewMinutes('expected',event);await view.whenStable();
      expect(memory.entries().find(entry=>entry.taskId===id)?.expectedMinutes).toBe(42);
      // Finish the same local callback used after the radar's visual animation.
      memory.insertToConsoleFromRadar(id);
      expect(memory.consoleVisibleEntries().some(entry=>entry.taskId===id)).toBe(true);
    }finally{view.destroy();}
  });
  it('desktop Focus renders the quiet console and the left-wall candidate preview',async()=>{
    const view=await render('radar-preview');try{
      const consoleStack=view.debugElement.query(By.directive(DockConsoleStackComponent)).componentInstance as DockConsoleStackComponent;
      const radarHost=view.nativeElement.querySelector('app-dock-radar-zone') as HTMLElement;
      const wall=view.nativeElement.querySelector('.radar-task-preview.radar-preview-wall') as HTMLElement;
      expect(consoleStack).not.toBeNull();
      expect(radarHost.querySelector('.dock-radar')?.classList.contains('radar-preview-active')).toBe(true);
      expect(wall).not.toBeNull();
      expect(wall.textContent).toContain('备选任务');
      expect(view.nativeElement.querySelector('[data-testid="dock-v3-preview-promote"]')?.textContent).toContain('切换到此任务');
      const settings=wall.querySelector('details') as HTMLDetailsElement;
      expect(settings.open).toBe(false);
      (settings.querySelector('summary') as HTMLElement).click();
      expect(settings.open).toBe(true);
      expect(wall.querySelector('input[aria-label="预计分钟"]')).not.toBeNull();
    }finally{view.destroy();}
  });
  it('pages dense star fields independently and reaches every task without storage',async()=>{
    const write=vi.spyOn(Storage.prototype,'setItem');
    const view=await render('radar-dense');try{
      const radar=view.debugElement.query(By.directive(DockRadarZoneComponent)).componentInstance as DockRadarZoneComponent;
      expect(radar.waitingStars()).toHaveLength(32);
      expect(radar.backupStars()).toHaveLength(30);
      const capacity=radar.starLimit();
      expect(radar.waitingStarPoints()).toHaveLength(capacity);
      expect(radar.backupStarPoints()).toHaveLength(capacity);
      expect(radar.waitingStarOverflow()).toHaveLength(32-capacity);
      expect(radar.backupStarOverflow()).toHaveLength(30-capacity);
      expect(radar.showComboOverflowPanel()).toBe(false);
      expect(radar.showBackupOverflowPanel()).toBe(false);
      const seen=new Set<string>();
      for(let index=0;index<radar.backupGroups().length;index++){
        radar.visibleBackupStars().forEach(entry=>seen.add(entry.taskId));
        if(index<radar.backupGroups().length-1)(view.nativeElement.querySelector('[aria-label="下一组备选任务"]') as HTMLButtonElement).click();
        view.detectChanges();
      }
      expect(seen.size).toBe(30);
      expect(radar.waitingPage()).toBe(0);
      expect(radar.waitingStarPoints()).toHaveLength(capacity);
      expect((view.nativeElement.querySelector('[aria-label="下一组备选任务"]') as HTMLButtonElement).disabled).toBe(true);
      expect(write).not.toHaveBeenCalled();
    }finally{view.destroy();}
  });
  it('keeps backup positions when another task leaves and avoids recomputing them on clock ticks',async()=>{
    const view=await render('radar-stars');try{
      const radar=view.debugElement.query(By.directive(DockRadarZoneComponent)).componentInstance as DockRadarZoneComponent;
      const memory=view.componentInstance.memory;
      const initial=radar.backupStarPoints();
      memory.tick.update(value=>value+1);view.detectChanges();
      expect(radar.backupStarPoints()).toBe(initial);
      const removed=initial[0].entry.taskId;
      memory.entries.update(entries=>entries.filter(entry=>entry.taskId!==removed));view.detectChanges();
      for(const point of radar.backupStarPoints()){
        const previous=initial.find(old=>old.entry.taskId===point.entry.taskId);
        if(previous)expect([point.x,point.y,point.slot]).toEqual([previous.x,previous.y,previous.slot]);
      }
      expect(radar.starTime({...memory.entries()[0],status:'suspended_waiting',waitMinutes:120,waitStartedAt:new Date(Date.now()).toISOString()})).toMatch(/^2:00:0[01]$/);
    }finally{view.destroy();}
  });
  it('keeps wall editing and direct star switching intact, then dismisses on empty canvas',async()=>{
    const view=await render('radar-stars-preview');try{
      const radar=view.debugElement.query(By.directive(DockRadarZoneComponent)).componentInstance as DockRadarZoneComponent;
      const dispatch=(element:Element)=>element.dispatchEvent(new MouseEvent('pointerdown',{bubbles:true,button:0}));
      const first=radar.previewTaskId();
      dispatch(view.nativeElement.querySelector('.radar-preview-wall h2'));
      expect(radar.previewTaskId()).toBe(first);
      const star=view.nativeElement.querySelector('.constellation-star.backup') as HTMLButtonElement;
      dispatch(star);expect(radar.previewTaskId()).toBe(first);
      star.click();view.detectChanges();expect(radar.previewTaskId()).not.toBe(first);
      dispatch(view.nativeElement.querySelector('.dock-radar'));view.detectChanges();
      expect(view.nativeElement.querySelector('.radar-preview-wall')).toBeNull();
      expect(view.nativeElement.querySelectorAll('.constellation-star').length).toBeGreaterThan(0);
    }finally{view.destroy();}
  });
  it('legacy follower overlay still owns pointer hit testing before the fix',async()=>{
    const legacy=await render('follower-overlay-before');try{
      const stack=legacy.debugElement.query(By.directive(DockConsoleStackComponent)).nativeElement as HTMLElement;
      expect(stack.classList.contains('pointer-events-auto')).toBe(true);
      expect(stack.classList.contains('pointer-events-none')).toBe(false);
      expect(stack.hasAttribute('inert')).toBe(false);
      expect(legacy.nativeElement.querySelector('[data-testid="dock-follower-probe-target"]')).not.toBeNull();
    }finally{legacy.destroy();}
  });
  it('read-only follower overlay releases pointer hit testing to the content underneath',async()=>{
    const fixed=await render('follower-overlay');try{
      const stack=fixed.debugElement.query(By.directive(DockConsoleStackComponent)).nativeElement as HTMLElement;
      expect(stack.classList.contains('pointer-events-none')).toBe(true);
      expect(stack.classList.contains('pointer-events-auto')).toBe(false);
      expect(stack.hasAttribute('inert')).toBe(true);
      const readout=fixed.nativeElement.querySelector('[data-testid="dock-follower-probe-readout"]') as HTMLElement;
      expect(readout.textContent?.trim()).not.toBe('');
    }finally{fixed.destroy();}
  });
  it('two desktop previews never share their in-memory engine',async()=>{
    const first=await render();const second=TestBed.createComponent(DemoDesktopDockPreviewComponent);
    second.detectChanges();await second.whenStable();second.detectChanges();try{
      const id=first.componentInstance.memory.entries()[0].taskId;
      first.componentInstance.memory.completeTask(id);
      expect(second.componentInstance.memory.entries()).toHaveLength(5);
      expect(second.componentInstance.memory.entries().some(entry=>entry.taskId===id)).toBe(false);
    }finally{first.destroy();second.destroy();}
  });
  it('accepts fast full-stack choices, keeps the protected task and restores an early wait deadline',async()=>{
    const view=await render('transition-full');try{
      const radar=view.debugElement.query(By.directive(DockRadarZoneComponent)).componentInstance as DockRadarZoneComponent;
      const memory=view.componentInstance.memory;
      const main=memory.entries()[0];const b=memory.entries()[4];const c=memory.entries()[5];
      radar.promoteToConsole(b.taskId);radar.promoteToConsole(c.taskId);view.detectChanges();
      expect(memory.focusingEntry()?.taskId).toBe(c.taskId);
      expect(memory.consoleVisibleEntries()).toHaveLength(4);
      expect(memory.consoleVisibleEntries().some(entry=>entry.taskId===main.taskId&&entry.isMain)).toBe(true);
      expect(radar.backupStars().some(entry=>memory.consoleVisibleEntries().some(card=>card.taskId===entry.taskId))).toBe(false);
      const waiting={...memory.entries()[3],status:'suspended_waiting' as const,waitMinutes:10,waitStartedAt:new Date().toISOString()};
      memory.entries.update(entries=>entries.map(entry=>entry.taskId===waiting.taskId?waiting:entry));view.detectChanges();
      radar.promoteToConsole(waiting.taskId);view.detectChanges();
      expect(radar.earlyWaitUndo()?.taskId).toBe(waiting.taskId);
      await radar.undoEarlyWait();view.detectChanges();
      expect(memory.focusingEntry()?.taskId).toBe(c.taskId);
      expect(memory.entries().find(entry=>entry.taskId===waiting.taskId)?.waitStartedAt).toBe(waiting.waitStartedAt);
    }finally{view.destroy();}
  });
});
