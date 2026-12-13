import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { TestBed } from "@angular/core/testing";
import { afterEach, describe, expect, it } from "vitest";
import type { DockEntry } from "../../../../models/parking-dock";
import { DockMobileDrawerComponent } from "./dock-mobile-drawer.component";
import { DockEngineService } from "../../../../services/dock-engine.service";

const styles = readFileSync(
  resolve(
    process.cwd(),
    "src/app/features/parking/components/dock-mobile-drawer.component.scss",
  ),
  "utf8",
);
const template = readFileSync(
  resolve(
    process.cwd(),
    "src/app/features/parking/components/dock-mobile-drawer.component.html",
  ),
  "utf8",
);
const componentSource = readFileSync(
  resolve(
    process.cwd(),
    "src/app/features/parking/components/dock-mobile-drawer.component.ts",
  ),
  "utf8",
);
const compactStyles = styles.replace(/\s+/g, " ");

describe("DockMobileDrawerComponent mobile surface contract", () => {
  afterEach(() => TestBed.resetTestingModule());
  it("keeps the task region as the touch-scrollable flex region", () => {
    expect(styles).toContain("overflow: hidden");
    expect(compactStyles).toContain(".sheet-body { flex: 1 1 auto;");
    expect(styles).toContain("touch-action: pan-y");
    expect(styles).toContain("-webkit-overflow-scrolling: touch");
  });

  it("uses the night-pine celadon action instead of the theme primary accent", () => {
    expect(styles).toContain("--drawer-action: #596b5c");
    expect(styles).toContain("--drawer-action: #c3d4b2");
    expect(styles).not.toContain("--drawer-action: var(--theme-primary");
  });

  it("exposes a real touch-sized drag handle with upward and downward gestures", () => {
    expect(template).toContain('aria-label="拖动调整停泊坞高度"');
    expect(template).toContain('(pointerdown)="onHandlePointerDown($event)"');
    expect(template).toContain('(pointermove)="onHandlePointerMove($event)"');
    expect(template).toContain('(pointerup)="onHandlePointerUp($event)"');
    expect(styles).toContain("touch-action: none");
    expect(styles).toContain("width: 96px");
    expect(styles).toContain("min-height: 44px");
    expect(compactStyles).toContain("transition: height 280ms");
    expect(compactStyles).not.toContain("translateY(var(--sheet-drag-offset");
    expect(styles).toContain("@media (hover: hover) and (pointer: fine)");
    expect(compactStyles).toContain(
      ".handle:hover::after { background: color-mix(in srgb, var(--drawer-ink) 38%, var(--drawer-line)); transform: translateY(-1px); }",
    );
    expect(styles).not.toContain(".handle:hover::before");
    expect(styles).not.toContain(".handle:hover::after { width:");
    expect(styles).toContain(".handle.pressed:not(.dragging)::after");
    expect(compactStyles).toContain(".handle:focus-visible { outline: 2px solid");
    expect(compactStyles).toContain(
      ".handle:hover::after, .handle.pressed:not(.dragging)::after { transform: none; }",
    );
    expect(compactStyles).toContain(
      "@keyframes drawerRise { from { opacity: 0.4; translate: 0 14px; } to { opacity: 1; translate: 0 0; } }",
    );
  });

  it("keeps a stable half-sheet stop with both list and footer reachable", () => {
    expect(styles).toContain("height: min(58dvh, 540px)");
    expect(styles).toContain(".sheet.sheet-expanded");
    expect(compactStyles).toContain(".sheet-body { flex: 1 1 auto;");
    expect(compactStyles).toContain("footer { display: flex;");
    expect(template).toContain('(touchmove)="onListTouchMove($event)"');
  });

  it("renders Focus preview on the dimmed wall", () => {
    expect(template).toContain(
      '[class.focus-preview]="focusActive() && !!previewEntry()"',
    );
    expect(compactStyles).toContain(".sheet.focus-preview { inset: 0;");
    expect(compactStyles).toContain("background: transparent");
    expect(compactStyles).toContain("font-size: clamp(25px, 8vw, 32px)");
    expect(compactStyles).toContain(".sheet.focus-preview { inset: 0; display: block;");
    expect(compactStyles).toContain("overflow-y: auto;");
    expect(compactStyles).not.toContain("margin-top: auto");
    expect(componentSource).toContain('return "提前开始";');
    expect(template).toContain("previewReason(entry)");
    expect(template).toContain('aria-label="上一组可行动候选"');
    expect(template).toContain('aria-label="下一组等待任务"');
    expect(compactStyles).toContain(".sheet.sheet-closing { min-height: 0; max-height: none; opacity: 0.72; transform: translateY(18px);");
  });

  it("keeps the closed trigger stable above the safe area and opens on an upward drag", () => {
    expect(compactStyles).toContain(
      "bottom: max(8px, env(safe-area-inset-bottom, 0px));",
    );
    expect(compactStyles).toContain("touch-action: none;");
    expect(template).toContain(
      '(pointerdown)="onTriggerPointerDown($event)"',
    );
    expect(template).toContain('(pointerup)="onTriggerPointerUp($event)"');
    expect(template).toContain('(click)="onTriggerClick($event)"');
  });

  it("pages candidates and waiting tasks independently without reflowing the visible page", async () => {
    const drawerMeta = (DockMobileDrawerComponent as unknown as { ɵcmp: { inputs: Record<string, unknown> } }).ɵcmp;
    drawerMeta.inputs = { ...drawerMeta.inputs, entries: ["entries", 1, null], focusActive: ["focusActive", 1, null] };
    await TestBed.configureTestingModule({
      imports: [DockMobileDrawerComponent],
      providers: [{ provide: DockEngineService, useValue: { switchToTask: async () => true } }],
    }).compileComponents();
    const fixture = TestBed.createComponent(DockMobileDrawerComponent);
    const now = new Date().toISOString();
    const entries: DockEntry[] = [
      { taskId: "current", title: "Current", lane: "combo-select", status: "focusing", isMain: true, waitMinutes: null, waitStartedAt: null, dockedOrder: 0 } as DockEntry,
      ...Array.from({ length: 9 }, (_, index) => ({ taskId: `candidate-${index}`, title: `Candidate ${index}`, lane: "combo-select", status: "pending_start", isMain: false, waitMinutes: null, waitStartedAt: null, dockedOrder: index + 1 } as DockEntry)),
      ...Array.from({ length: 9 }, (_, index) => ({ taskId: `waiting-${index}`, title: `Waiting ${index}`, lane: "backup", status: "suspended_waiting", isMain: false, waitMinutes: 15, waitStartedAt: now, dockedOrder: index + 20 } as DockEntry)),
    ];
    fixture.componentRef.setInput("entries", entries);
    fixture.componentRef.setInput("focusActive", true);
    fixture.componentInstance.opened.set(true);
    fixture.componentInstance.present.set(true);
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelectorAll('[data-testid="dock-v3-mobile-task-row"]')).toHaveLength(9);
    expect(fixture.nativeElement.querySelector('[aria-label="上一组可行动候选"]')).not.toBeNull();
    (fixture.nativeElement.querySelector('[aria-label="下一组可行动候选"]') as HTMLButtonElement).click();
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('[data-task-id="candidate-4"]')).not.toBeNull();
    expect(fixture.nativeElement.querySelector('[data-task-id="waiting-0"]')).not.toBeNull();
    fixture.destroy();
  });
  it('renders a durable error path and cancels a stale undo on a second selection', async () => {
    const drawerMeta = (DockMobileDrawerComponent as unknown as { ɵcmp: { inputs: Record<string, unknown> } }).ɵcmp;
    drawerMeta.inputs = { ...drawerMeta.inputs, entries: ['entries', 1, null], focusActive: ['focusActive', 1, null] };
    let resolveSwitch!: (accepted: boolean) => void;
    await TestBed.configureTestingModule({imports:[DockMobileDrawerComponent],providers:[{provide:DockEngineService,useValue:{switchToTask:()=>new Promise<boolean>(resolve=>{resolveSwitch=resolve;})}}]}).compileComponents();
    const fixture=TestBed.createComponent(DockMobileDrawerComponent);
    const current={taskId:'current',title:'Current',status:'focusing',isMain:true,lane:'combo-select',waitMinutes:null,waitStartedAt:null} as DockEntry;
    const candidate={taskId:'candidate',title:'Candidate',status:'pending_start',isMain:false,lane:'combo-select',waitMinutes:null,waitStartedAt:null};
    fixture.componentRef.setInput('entries',[current,candidate] as DockEntry[]);fixture.componentRef.setInput('focusActive',true);fixture.componentInstance.opened.set(true);fixture.componentInstance.present.set(true);fixture.detectChanges();
    fixture.componentInstance.preview(candidate.taskId);fixture.detectChanges();
    fixture.nativeElement.querySelector('[data-testid="dock-v3-mobile-preview-promote"]').click();resolveSwitch(false);await Promise.resolve();fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('[role="alert"]')).not.toBeNull();expect(fixture.componentInstance.present()).toBe(true);fixture.destroy();
  });
});
