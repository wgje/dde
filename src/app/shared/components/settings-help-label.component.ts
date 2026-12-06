import { DOCUMENT } from '@angular/common';
import { ChangeDetectionStrategy, Component, ElementRef, HostListener, Input, OnDestroy, ViewChild, inject, signal } from '@angular/core';

/** Shared help affordance. The label owns disclosure; adjacent controls own setting changes. */
@Component({
  selector: 'app-settings-help-label',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <button #trigger type="button" class="settings-help-trigger"
      data-testid="settings-help-trigger"
      [attr.aria-expanded]="expanded()"
      [attr.aria-controls]="tooltipId"
      [attr.aria-describedby]="expanded() ? tooltipId : null"
      (pointerdown)="onPointerDown()"
      (pointerenter)="onPointerEnter($event)"
      (pointerleave)="onPointerLeave()"
      (focus)="onFocus()"
      (blur)="close()"
      (click)="toggle($event)">{{ label }}</button>
    <span #tooltip class="settings-help-tooltip" popover="manual" role="tooltip"
      data-testid="settings-help-tooltip" [id]="tooltipId"
      [attr.aria-hidden]="!expanded()"
      (pointerenter)="cancelClose()" (pointerleave)="onPointerLeave()">{{ help }}</span>
  `,
  styles: [`
    :host { display:inline; min-width:0; font-family:inherit; color:inherit; }
    .settings-help-trigger {
      display:inline; max-width:100%; margin:0; padding:0; border:0;
      background:none; color:inherit; font-family:inherit; font-size:inherit; font-weight:inherit; line-height:inherit;
      text-align:start; white-space:normal; cursor:help; border-radius:2px;
      text-decoration:none; -webkit-tap-highlight-color:transparent;
    }
    .settings-help-trigger:focus-visible { outline:2px solid #6366f1; outline-offset:4px; }
    .settings-help-tooltip {
      display:none; position:fixed; inset:auto; z-index:1000; margin:0;
      width:max-content; max-width:min(280px,calc(100vw - 32px));
      box-sizing:border-box; padding:8px 12px; border:1px solid #cbd5e1;
      border-radius:6px; background:#fff; color:#334155;
      font-size:12px; font-weight:400; line-height:1.5; text-align:start;
      overflow-wrap:anywhere; white-space:normal;
      box-shadow:0 4px 12px rgb(15 23 42 / 10%);
    }
    :host-context([data-color-mode="dark"]) .settings-help-tooltip {
      border-color:#57534e; background:#292524; color:#e7e5e4;
    }
  `],
})
export class SettingsHelpLabelComponent implements OnDestroy {
  @Input() label = '';
  @Input() help = '';
  @Input() hoverDelay = 450;
  @ViewChild('trigger', { static: true }) private trigger!: ElementRef<HTMLButtonElement>;
  @ViewChild('tooltip', { static: true }) private tooltip!: ElementRef<HTMLElement>;

  readonly tooltipId = `settings-help-${crypto.randomUUID()}`;
  readonly expanded = signal(false);
  private readonly document = inject(DOCUMENT);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  private showTimer: ReturnType<typeof setTimeout> | undefined;
  private closeTimer: ReturnType<typeof setTimeout> | undefined;
  private pointerFocus = false;
  private pinned = false;
  private keyboardFocus = false;
  private readonly onScroll = () => this.close();

  constructor() {
    // Capture nested modal scrolling too, not just window scrolling.
    this.document.addEventListener('scroll', this.onScroll, true);
  }

  onPointerDown(): void { this.pointerFocus = true; }

  onPointerEnter(event: PointerEvent): void {
    if (event.pointerType === 'touch') return;
    this.clearShowTimer();
    this.cancelClose();
    this.showTimer = setTimeout(() => this.show(), this.hoverDelay);
  }

  onPointerLeave(): void {
    this.clearShowTimer();
    if (this.pinned || this.keyboardFocus) return;
    this.cancelClose();
    // Allow the pointer to cross the small gap between label and help.
    this.closeTimer = setTimeout(() => this.close(), 150);
  }

  onFocus(): void {
    if (this.pointerFocus) return;
    this.keyboardFocus = true;
    this.show();
  }

  toggle(event: Event): void {
    // A help-label tap must never bubble into a setting toggle or modal close.
    event.preventDefault();
    event.stopPropagation();
    this.pointerFocus = false;
    this.pinned = !this.pinned;
    if (this.pinned) this.show();
    else this.close();
  }

  show(): void {
    this.clearShowTimer();
    this.cancelClose();
    if (!this.help.trim() || this.expanded()) return;
    this.document.dispatchEvent(new CustomEvent('nanoflow-settings-help-open', { detail: this.tooltipId }));
    const tooltip = this.tooltip.nativeElement;
    this.expanded.set(true);
    tooltip.style.display = 'block';
    // The top layer avoids clipping inside the modal's scrolling/transformed surface.
    if (tooltip.isConnected && typeof tooltip.showPopover === 'function') tooltip.showPopover();
    this.positionTooltip();
  }

  close(): void {
    this.clearShowTimer();
    this.cancelClose();
    this.pinned = false;
    this.keyboardFocus = false;
    this.pointerFocus = false;
    this.expanded.set(false);
    const tooltip = this.tooltip?.nativeElement;
    if (!tooltip) return;
    if (typeof tooltip.hidePopover === 'function') tooltip.hidePopover();
    tooltip.style.display = 'none';
  }

  cancelClose(): void {
    if (this.closeTimer !== undefined) clearTimeout(this.closeTimer);
    this.closeTimer = undefined;
  }

  @HostListener('document:pointerdown', ['$event'])
  onOutsidePointer(event: PointerEvent): void {
    if (this.expanded() && !this.host.nativeElement.contains(event.target as Node)) this.close();
  }

  @HostListener('document:keydown.escape')
  onEscape(): void { this.close(); }

  @HostListener('window:resize')
  onResize(): void { this.close(); }

  @HostListener('document:nanoflow-settings-help-open', ['$event'])
  onOtherHelp(event: CustomEvent<string>): void {
    if (event.detail !== this.tooltipId) this.close();
  }

  ngOnDestroy(): void {
    this.close();
    this.document.removeEventListener('scroll', this.onScroll, true);
  }

  private clearShowTimer(): void {
    if (this.showTimer !== undefined) clearTimeout(this.showTimer);
    this.showTimer = undefined;
  }

  private positionTooltip(): void {
    const win = this.document.defaultView;
    if (!win) return;
    const anchor = this.trigger.nativeElement.getBoundingClientRect();
    const tooltip = this.tooltip.nativeElement;
    const bounds = tooltip.getBoundingClientRect();
    const margin = 16;
    const gap = 8;
    const left = Math.max(margin, Math.min(anchor.left, win.innerWidth - bounds.width - margin));
    const below = anchor.bottom + gap;
    const top = below + bounds.height <= win.innerHeight - margin
      ? below
      : Math.max(margin, anchor.top - bounds.height - gap);
    tooltip.style.left = `${left}px`;
    tooltip.style.top = `${top}px`;
  }
}
