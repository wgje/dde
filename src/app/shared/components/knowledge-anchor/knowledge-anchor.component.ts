import { ChangeDetectionStrategy, Component, ElementRef, EnvironmentInjector, HostListener, Injector, OnDestroy, ViewChild, afterNextRender, computed, effect, inject, input, signal } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { SIYUAN_ERROR_MESSAGES } from '../../../../config/siyuan.config';
import { AuthService } from '../../../../services/auth.service';
import { LoggerService } from '../../../../services/logger.service';
import type { ExternalSourceLink, SiyuanPreviewResult } from '../../../core/external-sources/external-source.model';
import { ExternalSourceLinkService } from '../../../core/external-sources/external-source-link.service';
import { SiyuanPreviewService, type SiyuanPreviewPromise } from '../../../core/external-sources/siyuan/siyuan-preview.service';
import { shortenSiyuanBlockId } from '../../../core/external-sources/siyuan/siyuan-link-parser';
import type { KnowledgeAnchorPopoverService } from './knowledge-anchor-popover.service';

const SHEET_PREVIEW_FALLBACK: SiyuanPreviewResult = { status: 'error', errorCode: 'unknown' };
const LONG_PRESS_DELAY_MS = 450;
const LONG_PRESS_MOVE_TOLERANCE_PX = 8;

type KnowledgeAnchorPreviewMode = 'full' | 'deep-link-only';

/**
 * 懒加载 popover service：CDK Overlay + ConnectedPositionStrategy 仅在桌面端 hover/focus 时需要，
 * 移动端只用底部 sheet（无 overlay）。通过动态 import + EnvironmentInjector.get 把 Overlay 相关
 * 字节移出初始 bundle。模块 promise 全局缓存，多实例共享同一份下载；导入失败时清除缓存以便后续 hover 重试。
 */
let popoverModulePromise: Promise<typeof import('./knowledge-anchor-popover.service')> | null = null;
function loadPopoverModule(): Promise<typeof import('./knowledge-anchor-popover.service')> {
  popoverModulePromise ??= import('./knowledge-anchor-popover.service').catch((error) => {
    popoverModulePromise = null;
    throw error;
  });
  return popoverModulePromise;
}

@Component({
  selector: 'app-knowledge-anchor',
  standalone: true,
  imports: [CommonModule, FormsModule],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="knowledge-anchor" [class.knowledge-anchor--compact]="compact()">
      @if (visibleLinks(); as activeLinks) {
        @if (activeLinks.length) {
          <div class="knowledge-anchor-list">
            @for (link of activeLinks; track link.id) {
              <div class="knowledge-anchor-row">
                <button
                  type="button"
                  data-testid="knowledge-anchor-chip"
                  class="knowledge-anchor-chip"
                  [attr.aria-haspopup]="isMobile() && previewMode() === 'full' ? 'dialog' : null"
                  [attr.aria-label]="'思源锚点：' + displayLabel(link)"
                  (mouseenter)="onMouseEnter($event, link)"
                  (mouseleave)="onMouseLeave()"
                  (focus)="onFocus($event, link)"
                  (blur)="onMouseLeave()"
                  (contextmenu)="onContextMenu($event, link)"
                  (pointerdown)="onPointerDown($event, link)"
                  (pointermove)="onPointerMove($event)"
                  (pointerup)="onPointerEnd()"
                  (pointercancel)="onPointerEnd()"
                  (click)="onChipClick($event, link)">
                  <svg aria-hidden="true" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-linecap="round" stroke-width="1.8" class="shrink-0">
                    <path d="m9 15 6-6M7 11l-2 2a4.25 4.25 0 0 0 6 6l2-2M11 7l2-2a4.25 4.25 0 0 1 6 6l-2 2"/>
                  </svg>
                  <span class="truncate">思源 {{ displayLabel(link) }}</span>
                </button>
                @if (canManage()) {
                  <button
                    type="button"
                    data-testid="knowledge-anchor-edit"
                    class="anchor-inline-action"
                    [attr.aria-label]="'修改思源关联：' + displayLabel(link)"
                    (click)="startEdit(link, $event)">修改</button>
                  <button
                    type="button"
                    data-testid="knowledge-anchor-remove"
                    class="anchor-inline-action anchor-inline-danger"
                    [attr.aria-label]="'删除思源关联：' + displayLabel(link)"
                    (click)="removeInline(link, $event)">删除</button>
                }
              </div>
            }
          </div>
        }
      }

      @if (showEditorForm()) {
        <form class="mt-1 flex flex-wrap items-stretch gap-1" (keydown.escape)="onReplaceEscape($event)" (submit)="bind($event)" (click)="$event.stopPropagation()">
          <label class="nf-outlined-field nf-outlined-field--compact knowledge-anchor-field">
            <span class="nf-outlined-field-label">思源链接</span>
            <input
              name="siyuanLink"
              [(ngModel)]="pendingInput"
              data-testid="knowledge-anchor-input"
              class="nf-outlined-field-control"
              [placeholder]="isReplacing() ? '粘贴新思源块链接，替换当前关联' : (firstLink() ? '粘贴思源块链接，新增关联' : '粘贴思源块链接')" />
          </label>
          <button type="submit" class="knowledge-anchor-submit shrink-0 rounded-full bg-indigo-600 px-2.5 py-1 text-[10px] font-bold text-white hover:bg-indigo-500">
            {{ isReplacing() ? '替换' : (firstLink() ? '新增' : '关联') }}
          </button>
          @if (isReplacing()) {
            <button type="button" class="anchor-edit-cancel shrink-0 rounded-full border border-slate-200 px-2.5 py-1 text-[10px] font-bold text-slate-500 hover:bg-slate-50 dark:border-stone-700 dark:text-stone-300 dark:hover:bg-stone-800" (click)="cancelEdit($event)">取消</button>
          }
        </form>
      }

      @if (sheetOpen() || actionMenuOpen()) {
        <!-- A native modal escapes the task and stage paint containment. -->
        <dialog #mobileDialog class="anchor-dialog" aria-modal="true"
          [attr.aria-label]="sheetOpen() ? '思源上下文' : '思源锚点操作'"
          (click)="onDialogClick($event)" (cancel)="dismissDialog($event)"
          (keydown.escape)="dismissDialog($event)">
          @if (sheetOpen() && activeLink(); as link) {
            <section
              class="anchor-panel anchor-sheet"
              data-testid="knowledge-anchor-sheet">
              <div class="anchor-heading">
                <div class="min-w-0">
                  <div class="anchor-title">思源上下文</div>
                  <div class="truncate anchor-path">{{ displayLabel(link) }}</div>
                </div>
                <button type="button" class="anchor-close" aria-label="关闭思源上下文" (click)="closeSheet()">关闭</button>
              </div>
              <div class="anchor-excerpt" tabindex="0" role="region" aria-label="思源正文">
                @if (sheetResult().status === 'loading') {
                  <div>正在读取思源块…</div>
                } @else {
                  @if (sheetResult().preview; as preview) {
                    <p class="whitespace-pre-wrap">{{ preview.excerpt || preview.plainText || '该块暂无可预览文本' }}</p>
                    @if (preview.childBlocks?.length) {
                      <ul class="mt-2 list-disc pl-4">
                        @for (child of preview.childBlocks; track child.id) { <li>{{ child.content }}</li> }
                      </ul>
                    }
                    @if (preview.truncated) { <div class="mt-2 anchor-path">更多内容请打开思源</div> }
                  } @else {
                    <div class="anchor-path">{{ sheetErrorMessage() }}</div>
                  }
                }
              </div>
              <div class="anchor-actions">
                <button type="button" class="sheet-action" (click)="open(link)">打开思源</button>
                <button type="button" class="sheet-action" (click)="refreshSheet(link)">刷新缓存</button>
                @if (canManage()) { <button type="button" class="sheet-action" (click)="editFromSheet(link)">修改关联</button> }
                @if (canManage()) { <button type="button" class="sheet-action sheet-action-danger" (click)="remove(link)">解除关联</button> }
              </div>
            </section>
          }
          @if (actionMenuOpen() && menuLink(); as link) {
            <section class="anchor-panel anchor-menu"
              data-testid="knowledge-anchor-action-menu">
              @if (previewMode() === 'full') {
                <button type="button" class="menu-action" (click)="previewFromMenu(link)">预览</button>
              }
              <button type="button" class="menu-action" (click)="openFromMenu(link)">打开思源</button>
              @if (previewMode() === 'full') {
                <button type="button" class="menu-action" (click)="refreshFromMenu(link)">刷新缓存</button>
              }
              @if (canManage()) {
                <button type="button" class="menu-action" (click)="editFromMenu(link)">修改关联</button>
                <button type="button" class="menu-action menu-action-danger" (click)="removeFromMenu(link)">解除关联</button>
              }
              <button type="button" class="menu-action anchor-cancel" (click)="closeActionMenu()">取消</button>
            </section>
          }
        </dialog>
      }
    </div>
  `,
  styles: [`
    .knowledge-anchor {
      --nf-field-surface: #fbfbff;
      --nf-field-text: #2f2b45;
      --nf-field-muted: #726d88;
      --nf-field-border: #8b849f;
      --nf-field-hover: #8e88a8;
      --nf-field-focus: #6366f1;
      --nf-field-error: #b3261e;
      --nf-field-disabled: #f1f0f6;
    }
    :host-context(.dark) .knowledge-anchor,
    :host-context([data-color-mode="dark"]) .knowledge-anchor {
      --nf-field-surface: #1e1c2b;
      --nf-field-text: #e6e3f5;
      --nf-field-muted: #aaa5c2;
      --nf-field-border: #79728f;
      --nf-field-hover: #928daa;
      --nf-field-focus: #a5b4fc;
      --nf-field-error: #f2b8b5;
      --nf-field-disabled: #292637;
    }
    .knowledge-anchor-field { flex: 1 1 12rem; min-width: min(12rem, 100%); }
    .knowledge-anchor-list { display: flex; min-width: 0; max-width: 100%; flex-direction: column; align-items: flex-start; gap: .25rem; }
    .knowledge-anchor-row { display: flex; min-width: 0; max-width: 100%; flex-wrap: wrap; align-items: center; gap: .25rem; }
    .knowledge-anchor-chip { display: inline-flex; max-width: 100%; align-items: center; gap: 0.25rem; border-radius: 999px; border: 1px solid rgba(99,102,241,.18); background: rgba(99,102,241,.06); padding: .18rem .45rem; font-size: 10px; color: rgb(79 70 229); transition: box-shadow .15s ease, border-color .15s ease, background .15s ease; }
    .knowledge-anchor-chip:hover, .knowledge-anchor-chip:focus-visible { border-color: rgba(99,102,241,.45); background: rgba(99,102,241,.1); box-shadow: 0 4px 14px rgba(79,70,229,.12); outline: none; }
    :host-context(.dark) .knowledge-anchor-chip, :host-context([data-color-mode="dark"]) .knowledge-anchor-chip { color: rgb(165 180 252); background: rgba(99,102,241,.14); border-color: rgba(129,140,248,.25); }
    .knowledge-anchor--compact .knowledge-anchor-chip { padding: .12rem .35rem; font-size: 9px; }
    .anchor-inline-action { border-radius: 999px; border: 1px solid rgb(226 232 240); padding: .14rem .4rem; font-size: 10px; font-weight: 700; color: rgb(71 85 105); background: rgba(255,255,255,.84); }
    .anchor-inline-action:hover, .anchor-inline-action:focus-visible { background: rgb(248 250 252); outline: none; }
    .anchor-inline-danger { color: rgb(225 29 72); border-color: rgb(254 205 211); }
    :host-context(.dark) .anchor-inline-action, :host-context([data-color-mode="dark"]) .anchor-inline-action { background: rgba(41,37,36,.8); border-color: rgb(68 64 60); color: rgb(214 211 209); }
    :host-context(.dark) .anchor-inline-action:hover, :host-context([data-color-mode="dark"]) .anchor-inline-action:hover, :host-context(.dark) .anchor-inline-action:focus-visible, :host-context([data-color-mode="dark"]) .anchor-inline-action:focus-visible { background: rgb(41 37 36); }
    :host-context(.dark) .anchor-inline-danger, :host-context([data-color-mode="dark"]) .anchor-inline-danger { color: rgb(251 113 133); border-color: rgb(136 19 55); }
    :host-context(app-text-task-editor) .anchor-edit-cancel {
      min-height: var(--hit, 44px);
      min-width: var(--hit, 44px);
      font-size: 12px;
      border: 0;
      background: none;
      color: var(--muted, currentColor);
      border-radius: 7px;
    }
    .anchor-dialog {
      --panel-ink: var(--ink, #312e29);
      --panel-paper: var(--paper, #fffefa);
      --panel-muted: var(--muted, #706b61);
      --panel-accent: var(--accent, #276e68);
      --panel-danger: var(--danger, #af3933);
      --panel-line: color-mix(in srgb, var(--panel-ink) 15%, transparent);
      --panel-tint: color-mix(in srgb, var(--panel-accent) 10%, transparent);
      position: fixed;
      inset: 0;
      width: 100%;
      height: 100%;
      max-width: none;
      max-height: none;
      margin: 0;
      padding: 0;
      border: 0;
      background: transparent;
      color: var(--panel-ink);
      overscroll-behavior: contain;
      z-index: 63;
    }
    :host-context(.dark) .anchor-dialog, :host-context([data-color-mode="dark"]) .anchor-dialog {
      --panel-ink: var(--ink, #f2eee8);
      --panel-paper: var(--paper, #302d2a);
      --panel-muted: var(--muted, #bbb5ad);
      --panel-accent: var(--accent, #8acfc3);
      --panel-danger: var(--danger, #ffaba3);
    }
    .anchor-dialog[open] { display: grid; align-items: end; justify-items: center; }
    .anchor-dialog::backdrop { background: rgb(20 17 14 / 42%); }
    .anchor-panel {
      background: var(--panel-paper);
      width: min(100%, 32rem);
      max-height: 90%;
      max-height: min(90dvh, 100%);
      overflow: auto;
      overscroll-behavior: contain;
      scrollbar-width: thin;
      scrollbar-color: var(--panel-line) transparent;
      padding: 14px 16px max(16px, env(safe-area-inset-bottom));
      border-radius: 18px 18px 0 0;
      box-shadow: 0 -8px 36px rgb(0 0 0 / 14%);
      text-align: left;
      font-weight: 400;
      font-size: 14px;
      line-height: 1.55;
      white-space: normal;
    }
    .anchor-sheet { display: flex; flex-direction: column; gap: 14px; min-width: 0; }
    .anchor-heading { flex: none; display: flex; justify-content: space-between; gap: 12px; align-items: center; }
    .anchor-title { font-size: 16px; font-weight: 600; }
    .anchor-path { color: var(--panel-muted); font-size: 12px; }
    .anchor-excerpt {
      overflow-wrap: anywhere;
      overflow-y: auto;
      overscroll-behavior: contain;
      min-height: 3.1em;
      max-height: 44vh;
      scrollbar-width: thin;
      scrollbar-color: var(--panel-line) transparent;
      user-select: text;
      -webkit-user-select: text;
    }
    .anchor-excerpt ::selection { background: color-mix(in srgb, var(--panel-accent) 25%, transparent); color: inherit; }
    .anchor-actions { flex: none; display: grid; grid-template-columns: 1fr 1fr; gap: 6px; }
    .anchor-panel button { min-height: 44px; min-width: 44px; border-radius: 9px; font-size: 14px; font-weight: 500; }
    .anchor-panel :focus-visible { outline: 2px solid var(--panel-accent); outline-offset: -2px; }
    .anchor-close { color: var(--panel-accent); }
    .sheet-action { border: 1px solid var(--panel-line); }
    .sheet-action:first-child { border-color: transparent; background: var(--panel-tint); color: var(--panel-accent); }
    .menu-action { display: block; width: 100%; padding: 8px 12px; text-align: left; }
    .anchor-cancel { text-align: center; margin-top: 6px; background: var(--panel-line); }
    .anchor-panel button:active { background: var(--panel-line); }
    .sheet-action-danger, .menu-action-danger { color: var(--panel-danger); }
    @media (max-height: 340px) {
      .anchor-panel { padding: 8px 12px max(8px, env(safe-area-inset-bottom)); }
      .anchor-sheet { gap: 6px; }
    }
    @media (prefers-reduced-motion: no-preference) {
      .anchor-panel { animation: sheet-enter 160ms ease-out; }
      @keyframes sheet-enter { from { opacity: .5; transform: translateY(12px); } }
    }
    /* 文本视图编辑器内沿用暖色描边字段与青色主操作，和同级按钮一致。 */
    :host-context(app-flow-task-detail) .knowledge-anchor {
      --nf-field-surface: inherit;
      --nf-field-text: inherit;
      --nf-field-muted: inherit;
      --nf-field-focus: inherit;
      --nf-field-border: inherit;
      --nf-field-hover: inherit;
      --nf-field-disabled: inherit;
      --nf-field-error: inherit;
    }
    :host-context(app-flow-task-detail) form { gap: 6px; padding-top: .65rem; }
    :host-context(app-flow-task-detail) .knowledge-anchor-field { min-width: min(9rem, 100%); flex-basis: 9rem; }
    :host-context(app-flow-task-detail) .knowledge-anchor-submit,
    :host-context(app-flow-task-detail) .knowledge-anchor-chip {
      color: var(--nf-field-focus);
      background: color-mix(in srgb, var(--nf-field-focus) 11%, var(--nf-field-surface));
      border: 1px solid color-mix(in srgb, var(--nf-field-focus) 30%, transparent);
      border-radius: 7px;
      font-size: 12px;
      font-weight: 500;
    }
    :host-context(app-flow-task-detail) .knowledge-anchor-row button { font-size: 12px; min-height: 30px; border-radius: 7px; }
    :host-context(app-flow-task-detail) .knowledge-anchor button:focus-visible { outline: 2px solid var(--nf-field-focus); outline-offset: -2px; }
    :host-context(app-flow-task-detail) .knowledge-anchor button:active { box-shadow: inset 0 0 0 1px currentColor; }
    @media (pointer: coarse), (max-width: 599px) {
      :host-context(app-flow-task-detail) .knowledge-anchor-row button,
      :host-context(app-flow-task-detail) form button { min-width: 44px; min-height: 44px; }
    }
    :host-context(app-text-task-editor) .knowledge-anchor { --nf-field-radius: 6px; --nf-field-surface: #fffdf9; --nf-field-text: #3f3832; --nf-field-muted: #7d7064; --nf-field-border: #8e8073; --nf-field-hover: #8d7b6b; --nf-field-focus: #4a8c8c; }
    :host-context([data-color-mode="dark"] app-text-task-editor) .knowledge-anchor { --nf-field-surface: #292524; --nf-field-text: #e7e2dc; --nf-field-muted: #afa59b; --nf-field-border: #776b60; --nf-field-hover: #928579; --nf-field-focus: #8fc4c4; }
    :host-context(app-text-task-editor) .knowledge-anchor-submit { border-radius: 6px; background: #4a8c8c; padding-inline: .75rem; font-size: 12px; font-weight: 600; }
    :host-context(app-text-task-editor) .knowledge-anchor-submit:hover { background: #3d7878; }
    :host-context(app-text-task-editor) .knowledge-anchor--compact .knowledge-anchor-chip { padding: .18rem .5rem; font-size: 11px; }
  `],
})
export class KnowledgeAnchorComponent implements OnDestroy {
  private readonly auth = inject(AuthService);
  private readonly linkService = inject(ExternalSourceLinkService);
  private readonly previewService = inject(SiyuanPreviewService);
  private readonly logger = inject(LoggerService).category('KnowledgeAnchor');
  private readonly envInjector = inject(EnvironmentInjector);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly injector = inject(Injector);
  private panel: HTMLDialogElement | undefined;

  @ViewChild('mobileDialog')
  set mobileDialog(ref: ElementRef<HTMLDialogElement> | undefined) {
    const panel = ref?.nativeElement;
    this.panel = panel;
    if (!panel?.isConnected || panel.open) return;
    if (this.suppressNextClick) {
      // After long press the browser can retarget the release click to the new
      // backdrop or even a destructive action under the finger. Guard capture,
      // then let a new pointer gesture or keyboard activation through immediately.
      panel.addEventListener('pointerdown', () => { this.suppressNextClick = false; }, { once: true });
      panel.addEventListener('click', event => {
        if (this.suppressNextClick && event.detail > 0) {
          event.stopImmediatePropagation();
          event.preventDefault();
        }
        this.suppressNextClick = false;
      }, { capture: true, once: true });
    }
    if (typeof panel.showModal === 'function') panel.showModal();
    else panel.setAttribute('open', '');
  }

  onDialogClick(event: MouseEvent): void {
    event.stopPropagation();
    if (event.target === event.currentTarget) this.dismissDialog(event);
  }

  dismissDialog(event: Event): void {
    event.preventDefault();
    event.stopPropagation();
    this.onDocumentEscape();
  }

  private hideDialog(): void {
    if (this.panel?.open) this.panel.close?.();
  }

  readonly taskId = input<string | null>(null);
  readonly isMobile = input(false);
  readonly editable = input(false);
  readonly manageable = input(false);
  readonly compact = input(false);
  readonly previewMode = input<KnowledgeAnchorPreviewMode>('full');
  readonly linksVersion = this.linkService.links;
  readonly links = computed(() => {
    this.linksVersion();
    const taskId = this.taskId();
    return taskId ? this.linkService.activeLinksForTask(taskId) : [];
  });
  readonly firstLink = computed(() => this.links()[0] ?? null);
  readonly canManage = computed(() => this.editable() || this.manageable());
  readonly visibleLinks = computed(() => {
    if (this.canManage()) return this.links();
    const link = this.firstLink();
    return link ? [link] : [];
  });
  readonly sheetOpen = signal(false);
  readonly activeLink = signal<ExternalSourceLink | null>(null);
  readonly sheetResult = signal<SiyuanPreviewResult>({ status: 'loading' });
  readonly actionMenuOpen = signal(false);
  readonly menuLink = signal<ExternalSourceLink | null>(null);
  readonly editingLinkId = signal<string | null>(null);
  readonly editingLink = computed(() => {
    const linkId = this.editingLinkId();
    return linkId ? this.links().find(link => link.id === linkId) ?? null : null;
  });
  readonly isReplacing = computed(() => this.editingLink() !== null);
  readonly showEditorForm = computed(() => this.editable() || (this.canManage() && this.isReplacing()));
  pendingInput = '';
  // Touch activation may not focus the chip before the modal opens.
  private originChip: HTMLElement | null = null;
  private menuOriginChip: HTMLElement | null = null;
  private previousOwnerId: string | null | undefined = undefined;
  private previewRequestGeneration = 0;
  private previewRequest: SiyuanPreviewPromise | null = null;
  private destroyed = false;
  private longPressTimer: ReturnType<typeof setTimeout> | null = null;
  private longPressStart: { x: number; y: number; link: ExternalSourceLink; origin: HTMLElement | null } | null = null;
  private suppressNextClick = false;
  /**
   * 已加载的 popover service 实例缓存。仅在 ngOnDestroy 时触发清理时短路使用，
   * 不主动 await 以避免 destroy 阻塞。
   */
  private popoverInstance: KnowledgeAnchorPopoverService | null = null;

  constructor() {
    effect(() => {
      const ownerId = this.auth.currentUserId();
      if (this.previousOwnerId === undefined) {
        this.previousOwnerId = ownerId;
        return;
      }
      if (this.previousOwnerId === ownerId) return;
      this.previousOwnerId = ownerId;
      this.clearOwnerBoundState();
    });
  }

  ngOnDestroy(): void {
    this.destroyed = true;
    this.hideDialog();
    this.previewRequestGeneration += 1;
    this.cancelLongPress();
    // popover 仅在桌面 hover 路径加载，未加载即未使用，无需清理。
    this.popoverInstance?.closeForHost(this.host.nativeElement);
    this.cancelPreviewRequest();
  }

  @HostListener('document:keydown.escape')
  onDocumentEscape(): void {
    if (this.actionMenuOpen()) {
      this.closeActionMenu();
      return;
    }
    if (this.sheetOpen()) this.closeSheet();
  }

  async bind(event: Event): Promise<void> {
    event.preventDefault();
    event.stopPropagation();
    const input = this.pendingInput.trim();
    const taskId = this.taskId();
    if (!input || !taskId) return;
    const editingLink = this.editingLink();
    const link = editingLink
      ? await this.linkService.replaceSiyuanBlock(editingLink.id, input)
      : await this.linkService.bindSiyuanBlock(taskId, input);
    if (link) this.clearEditor();
  }

  onMouseEnter(event: MouseEvent, link: ExternalSourceLink): void {
    if (this.isMobile() || this.previewMode() === 'deep-link-only') return;
    const origin = event.currentTarget instanceof HTMLElement ? event.currentTarget : null;
    if (!origin) return;
    void this.withOwnerScopedPopover((p) => p.scheduleOpen(link, origin, this.host.nativeElement))
      .catch((error) => {
        if (this.destroyed) return;
        this.logger.debug('桌面预览浮层加载失败（mouseenter）', {
          linkId: link.id,
          message: error instanceof Error ? error.message : 'unknown',
        });
      });
  }

  onFocus(event: FocusEvent, link: ExternalSourceLink): void {
    if (this.isMobile() || this.previewMode() === 'deep-link-only') return;
    const origin = event.currentTarget instanceof HTMLElement ? event.currentTarget : null;
    if (!origin) return;
    void this.withOwnerScopedPopover((p) => p.scheduleOpen(link, origin, this.host.nativeElement))
      .catch((error) => {
        if (this.destroyed) return;
        this.logger.debug('桌面预览浮层加载失败（focus）', {
          linkId: link.id,
          message: error instanceof Error ? error.message : 'unknown',
        });
      });
  }

  onMouseLeave(): void {
    if (this.isMobile()) return;
    // popover 未加载意味着从未打开过，直接忽略 leave；避免无谓地拉起 chunk。
    this.popoverInstance?.scheduleClose(this.host.nativeElement);
  }

  onChipClick(event: Event, link: ExternalSourceLink): void {
    event.stopPropagation();
    if (this.suppressNextClick) {
      event.preventDefault();
      this.suppressNextClick = false;
      return;
    }
    if (this.previewMode() === 'deep-link-only') {
      this.open(link);
      return;
    }
    if (this.isMobile()) {
      this.openSheet(link, event.currentTarget as HTMLElement);
      return;
    }
    this.open(link);
  }

  onContextMenu(event: MouseEvent, link: ExternalSourceLink): void {
    if (!this.isMobile()) return;
    event.preventDefault();
    event.stopPropagation();
    if (this.longPressStart) this.suppressNextClick = true;
    this.cancelLongPress();
    this.openActionMenu(link, event.currentTarget as HTMLElement);
  }

  onPointerDown(event: PointerEvent, link: ExternalSourceLink): void {
    if (!this.isMobile() || event.pointerType === 'mouse') return;
    this.cancelLongPress();
    const origin = event.currentTarget instanceof HTMLElement ? event.currentTarget : null;
    this.longPressStart = { x: event.clientX, y: event.clientY, link, origin };
    this.longPressTimer = setTimeout(() => {
      const start = this.longPressStart;
      if (!start) return;
      this.suppressNextClick = true;
      this.openActionMenu(start.link, start.origin);
      this.cancelLongPress();
    }, LONG_PRESS_DELAY_MS);
  }

  onPointerMove(event: PointerEvent): void {
    if (!this.longPressStart) return;
    const distanceX = Math.abs(event.clientX - this.longPressStart.x);
    const distanceY = Math.abs(event.clientY - this.longPressStart.y);
    if (distanceX > LONG_PRESS_MOVE_TOLERANCE_PX || distanceY > LONG_PRESS_MOVE_TOLERANCE_PX) {
      this.cancelLongPress();
    }
  }

  onPointerEnd(): void {
    this.cancelLongPress();
  }

  open(link: ExternalSourceLink): void {
    this.linkService.openLink(link);
  }

  async remove(link: ExternalSourceLink): Promise<void> {
    await this.linkService.removeLink(link.id);
    if (this.editingLinkId() === link.id) this.clearEditor();
    this.closeSheet();
  }

  startEdit(link: ExternalSourceLink, event?: Event): void {
    event?.preventDefault();
    event?.stopPropagation();
    this.closeSheet();
    this.closeActionMenu();
    this.pendingInput = link.uri || link.targetId;
    this.editingLinkId.set(link.id);
    afterNextRender(() => {
      if (this.editingLinkId() !== link.id) return;
      const input = this.host.nativeElement.querySelector<HTMLInputElement>('input[name="siyuanLink"]');
      if (!input) return;
      input.focus();
      // ngModel updates the replacement value in a microtask, resetting the caret.
      queueMicrotask(() => {
        if (document.activeElement === input && input.value === this.pendingInput) input.select();
      });
    }, { injector: this.injector });
  }

  onReplaceEscape(event: KeyboardEvent): void {
    if (!this.isReplacing() || event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
    event.preventDefault();
    event.stopPropagation();
    const input = event.target;
    if (input instanceof HTMLInputElement && input.selectionStart !== input.selectionEnd) {
      input.setSelectionRange(input.selectionEnd, input.selectionEnd);
      return;
    }
    this.cancelEdit();
  }

  cancelEdit(event?: Event): void {
    event?.preventDefault();
    event?.stopPropagation();
    const index = this.visibleLinks().findIndex(link => link.id === this.editingLinkId());
    this.clearEditor();
    const chips = this.host.nativeElement.querySelectorAll<HTMLButtonElement>('.knowledge-anchor-chip');
    chips[index]?.focus({ preventScroll: true });
  }

  async removeInline(link: ExternalSourceLink, event: Event): Promise<void> {
    event.preventDefault();
    event.stopPropagation();
    await this.remove(link);
  }

  displayLabel(link: ExternalSourceLink): string {
    return link.hpath || link.label || shortenSiyuanBlockId(link.targetId);
  }

  closeSheet(): void {
    this.previewRequestGeneration += 1;
    this.cancelPreviewRequest();
    if (this.sheetOpen()) this.hideDialog();
    this.sheetOpen.set(false);
    this.activeLink.set(null);
    this.sheetResult.set({ status: 'loading' });
    if (this.originChip instanceof HTMLElement && this.originChip.isConnected) {
      this.originChip.focus();
    }
    this.originChip = null;
  }

  closeActionMenu(): void {
    if (this.actionMenuOpen()) this.hideDialog();
    this.suppressNextClick = false;
    this.actionMenuOpen.set(false);
    this.menuLink.set(null);
    if (this.menuOriginChip instanceof HTMLElement && this.menuOriginChip.isConnected) {
      this.menuOriginChip.focus();
    }
    this.menuOriginChip = null;
  }

  async refreshSheet(link: ExternalSourceLink): Promise<void> {
    this.cancelPreviewRequest();
    const requestGeneration = ++this.previewRequestGeneration;
    const authFence = this.auth.captureAuthIdentityFence();
    this.sheetResult.set({ status: 'loading' });
    const request = this.previewService.preview(link, { forceRefresh: true });
    this.previewRequest = request;
    try {
      const result = await request;
      if (this.isCurrentPreviewRequest(link.id, requestGeneration, authFence)) {
        this.sheetResult.set(result);
      }
    } catch (error) {
      if (!this.isCurrentPreviewRequest(link.id, requestGeneration, authFence)) return;
      this.logger.warn('移动端思源预览刷新失败，降级为安全错误态', {
        linkId: link.id,
        message: error instanceof Error ? error.message : 'unknown',
      });
      this.sheetResult.set(SHEET_PREVIEW_FALLBACK);
    } finally {
      if (this.previewRequest === request) this.previewRequest = null;
    }
  }

  sheetErrorMessage(): string {
    const code = this.sheetResult().errorCode ?? 'extension-unavailable';
    return SIYUAN_ERROR_MESSAGES[code] ?? SIYUAN_ERROR_MESSAGES.unknown;
  }

  previewFromMenu(link: ExternalSourceLink): void {
    this.showMenuPreview(link, false);
  }

  openFromMenu(link: ExternalSourceLink): void {
    this.closeActionMenu();
    this.open(link);
  }

  refreshFromMenu(link: ExternalSourceLink): void {
    this.showMenuPreview(link, true);
  }

  editFromMenu(link: ExternalSourceLink): void {
    this.startEdit(link);
  }

  editFromSheet(link: ExternalSourceLink): void {
    this.startEdit(link);
  }

  async removeFromMenu(link: ExternalSourceLink): Promise<void> {
    this.closeActionMenu();
    await this.remove(link);
  }

  private clearEditor(): void {
    this.pendingInput = '';
    this.editingLinkId.set(null);
  }

  private openSheet(link: ExternalSourceLink, origin?: HTMLElement, forceRefresh = false): void {
    const requestGeneration = ++this.previewRequestGeneration;
    const authFence = this.auth.captureAuthIdentityFence();
    this.originChip = origin ?? null;
    this.activeLink.set(link);
    this.sheetOpen.set(true);
    this.sheetResult.set({ status: 'loading' });
    this.cancelPreviewRequest();
    const request = this.previewService.preview(link, { forceRefresh });
    this.previewRequest = request;
    void request
      .then(result => {
        if (this.isCurrentPreviewRequest(link.id, requestGeneration, authFence)) this.sheetResult.set(result);
      })
      .catch(() => {
        if (this.isCurrentPreviewRequest(link.id, requestGeneration, authFence)) {
          this.sheetResult.set(SHEET_PREVIEW_FALLBACK);
        }
      })
      .finally(() => {
        if (this.previewRequest === request) this.previewRequest = null;
      });
  }

  private isCurrentPreviewRequest(linkId: string, generation: number, authFence: string): boolean {
    return !this.destroyed
      && this.previewRequestGeneration === generation
      && this.auth.captureAuthIdentityFence() === authFence
      && this.activeLink()?.id === linkId;
  }

  private clearOwnerBoundState(): void {
    this.cancelLongPress();
    this.hideDialog();
    this.suppressNextClick = false;
    this.previewRequestGeneration += 1;
    this.cancelPreviewRequest();
    this.sheetOpen.set(false);
    this.activeLink.set(null);
    this.sheetResult.set({ status: 'loading' });
    this.actionMenuOpen.set(false);
    this.menuLink.set(null);
    this.clearEditor();
    this.originChip = null;
    this.menuOriginChip = null;
    this.popoverInstance?.closeForHost(this.host.nativeElement);
  }

  private cancelPreviewRequest(): void {
    const request = this.previewRequest;
    this.previewRequest = null;
    request?.cancel?.();
  }

  // Menu and preview share one modal. Keep the page inert until final dismissal.
  private showMenuPreview(link: ExternalSourceLink, refresh: boolean): void {
    const origin = this.menuOriginChip ?? undefined;
    this.menuOriginChip = null;
    this.menuLink.set(null);
    this.actionMenuOpen.set(false);
    this.suppressNextClick = false;
    this.openSheet(link, origin, refresh);
    afterNextRender(() => {
      this.panel?.querySelector<HTMLButtonElement>('.anchor-close')?.focus({ preventScroll: true });
    }, { injector: this.injector });
  }

  private openActionMenu(link: ExternalSourceLink, origin?: HTMLElement | null): void {
    if (this.actionMenuOpen()) return;
    this.closeSheet();
    this.menuOriginChip = origin ?? null;
    this.menuLink.set(link);
    this.actionMenuOpen.set(true);
  }

  private cancelLongPress(): void {
    if (this.longPressTimer !== null) {
      clearTimeout(this.longPressTimer);
      this.longPressTimer = null;
    }
    this.longPressStart = null;
  }

  /**
   * 懒解析 popover service：首次 hover/focus 触发 dynamic import，后续复用缓存实例。
   * 通过 EnvironmentInjector.get 复用 root 注入器（service 仍是 providedIn: 'root' 单例），
   * 避免 ManualBootstrapping 或 createEnvironmentInjector 的额外开销。
   */
  private async withPopover(action: (popover: KnowledgeAnchorPopoverService) => void): Promise<void> {
    if (this.destroyed) return;
    if (this.popoverInstance) {
      action(this.popoverInstance);
      return;
    }
    const mod = await loadPopoverModule();
    if (this.destroyed) return;
    this.popoverInstance ??= this.envInjector.get(mod.KnowledgeAnchorPopoverService);
    action(this.popoverInstance);
  }

  private withOwnerScopedPopover(action: (popover: KnowledgeAnchorPopoverService) => void): Promise<void> {
    if (this.destroyed) return Promise.resolve();
    const authFence = this.auth.captureAuthIdentityFence();
    return this.withPopover(popover => {
      if (!this.destroyed && this.auth.captureAuthIdentityFence() === authFence) action(popover);
    });
  }
}
