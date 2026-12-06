import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const styles = readFileSync(resolve(process.cwd(), 'src/app/features/parking/components/dock-mobile-drawer.component.scss'), 'utf8');
const template = readFileSync(resolve(process.cwd(), 'src/app/features/parking/components/dock-mobile-drawer.component.html'), 'utf8');

describe('DockMobileDrawerComponent mobile surface contract', () => {
  it('keeps the task region as the touch-scrollable flex region', () => {
    expect(styles).toContain('overflow: hidden');
    expect(styles).toContain('.sheet-body { flex: 1 1 auto;');
    expect(styles).toContain('touch-action: pan-y');
    expect(styles).toContain('-webkit-overflow-scrolling: touch');
  });

  it('uses the parking dock sage action instead of the theme primary accent', () => {
    expect(styles).toContain('--drawer-action: #687d5d');
    expect(styles).not.toContain('--drawer-action: var(--theme-primary');
  });

  it('exposes a real touch-sized drag handle with upward and downward gestures', () => {
    expect(template).toContain('aria-label="拖动调整停泊坞高度"');
    expect(template).toContain('(pointerdown)="onHandlePointerDown($event)"');
    expect(template).toContain('(pointermove)="onHandlePointerMove($event)"');
    expect(template).toContain('(pointerup)="onHandlePointerUp($event)"');
    expect(styles).toContain('touch-action: none');
    expect(styles).toContain('width: 96px');
    expect(styles).toContain('min-height: 44px');
    expect(styles).toContain('transition: transform 320ms');
    expect(styles).toContain('@media (hover: hover) and (pointer: fine)');
    expect(styles).toContain('.handle:hover::after { background: color-mix(in srgb, var(--drawer-ink) 38%, var(--drawer-line)); transform: translateY(-1px); }');
    expect(styles).not.toContain('.handle:hover::before');
    expect(styles).not.toContain('.handle:hover::after { width:');
    expect(styles).toContain('.handle.pressed:not(.dragging)::after');
    expect(styles).toContain('.handle:focus-visible { outline: 2px solid');
    expect(styles).toContain('.handle:hover::after, .handle.pressed:not(.dragging)::after { transform: none; }');
    expect(styles).toContain('@keyframes drawerRise { from { opacity: .4; translate: 0 14px; } to { opacity: 1; translate: 0 0; } }');
  });
});
