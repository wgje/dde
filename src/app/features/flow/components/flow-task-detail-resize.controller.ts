import { measureTaskDetailIntrinsicContentHeight } from './flow-task-detail-layout.helpers';

export interface TaskDetailResizeBounds {
  startY: number;
  startHeight: number;
  viewportHeight: number;
  minHeight: number;
  maxHeight: number;
  overscrollPx?: number;
}

interface TaskDetailResizeCallbacks {
  visualHeight: (height: number | null) => void;
  heightChanged: (vh: number) => void;
  activeChanged: (active: boolean) => void;
  reducedMotion: () => boolean;
}

/** Use laid-out extents so collapsed/descendant margins count once, unlike a sum of boxes. */
export function measureTaskDetailResizeContentHeight(content: HTMLElement): number {
  const children = Array.from(content.children, node => ({node, rect: node.getBoundingClientRect()}))
    .filter(({rect}) => Number.isFinite(rect.top) && Number.isFinite(rect.bottom) && rect.bottom > rect.top);
  if (!children.length) return measureTaskDetailIntrinsicContentHeight(content);
  const first = children[0];
  const last = children[children.length - 1];
  const style = window.getComputedStyle(content);
  const padding = (parseFloat(style.paddingTop) || 0) + (parseFloat(style.paddingBottom) || 0);
  const margins = (parseFloat(window.getComputedStyle(first.node).marginTop) || 0)
    + (parseFloat(window.getComputedStyle(last.node).marginBottom) || 0);
  return Math.max(0, last.rect.bottom - first.rect.top + padding + margins);
}

/** Pixel-space drag state. Only committed, bounded heights cross the parent boundary. */
export class TaskDetailResizeController {
  private bounds: TaskDetailResizeBounds | null = null;
  private frame: number | null = null;
  private latestY = 0;
  private visual = 0;
  private target = 0;
  private rawStartHeight = 0;
  private generation = 0;
  private phase: 'idle' | 'drag' | 'settle' = 'idle';

  constructor(private readonly callbacks: TaskDetailResizeCallbacks) {}

  start(bounds: TaskDetailResizeBounds): boolean {
    const wasActive = this.phase !== 'idle';
    this.reset(false);
    if (![bounds.startY, bounds.startHeight, bounds.viewportHeight, bounds.minHeight, bounds.maxHeight].every(Number.isFinite)
      || bounds.viewportHeight <= 0 || bounds.minHeight < 0 || bounds.maxHeight < bounds.minHeight) {
      if (wasActive) { this.callbacks.visualHeight(null); this.callbacks.activeChanged(false); }
      return false;
    }
    this.bounds = bounds;
    this.latestY = bounds.startY;
    this.visual = bounds.startHeight;
    this.target = this.clamp(bounds.startHeight);
    const offset = bounds.startHeight - this.target;
    const limit = this.overscrollLimit(offset);
    // Invert the resistance when re-grabbing an in-flight return; do not compress
    // the already-resisted displacement a second time on the first move.
    const distance = Math.min(Math.abs(offset), Math.max(0, limit - 0.01));
    const rawOffset = limit > 0 ? limit * distance / (limit - distance) : 0;
    this.rawStartHeight = this.target + Math.sign(offset) * rawOffset;
    this.phase = 'drag';
    if (!wasActive) this.callbacks.activeChanged(true);
    this.callbacks.visualHeight(this.visual);
    return true;
  }

  move(clientY: number): void {
    if (this.phase !== 'drag' || !Number.isFinite(clientY)) return;
    this.latestY = clientY;
    if (this.frame !== null) return;
    const generation = this.generation;
    this.frame = requestAnimationFrame(() => {
      if (generation !== this.generation || this.phase !== 'drag') return;
      this.frame = null;
      this.applyLatest();
    });
  }

  finish(): void {
    if (this.phase !== 'drag' || !this.bounds) return;
    this.cancelFrame();
    this.applyLatest(); // Do not lose the final move when release precedes the next frame.
    const offset = this.visual - this.target;
    this.phase = 'settle';
    const generation = this.generation;
    if (Math.abs(offset) < 0.25 || this.callbacks.reducedMotion()) {
      this.callbacks.visualHeight(this.target);
      // Parent height publications may themselves be frame-coalesced. Keep the final
      // pixel height until that publication has had a frame before restoring auto.
      this.frame = requestAnimationFrame(() => {
        if (generation !== this.generation || this.phase !== 'settle') return;
        this.frame = null;
        this.complete();
      });
      return;
    }
    let started: number | null = null;
    const animate = (timestamp: number) => {
      if (generation !== this.generation || this.phase !== 'settle') return;
      this.frame = null;
      started ??= timestamp;
      const seconds = Math.max(0, timestamp - started) / 1000;
      // Critically damped return: no oscillation or velocity-dependent runaway.
      const displacement = offset * (1 + 22 * seconds) * Math.exp(-22 * seconds);
      if (Math.abs(displacement) < 0.25 || seconds >= 0.5 || this.callbacks.reducedMotion()) {
        this.complete(); return;
      }
      this.visual = this.target + displacement;
      this.callbacks.visualHeight(this.visual);
      this.frame = requestAnimationFrame(animate);
    };
    this.frame = requestAnimationFrame(animate);
  }

  cancel(): void { this.reset(true); }

  private reset(notify: boolean): void {
    this.generation++;
    this.cancelFrame();
    if (this.phase === 'idle') return;
    this.phase = 'idle';
    this.bounds = null;
    if (notify) {
      this.callbacks.visualHeight(null);
      this.callbacks.activeChanged(false);
    }
  }

  private applyLatest(): void {
    const bounds = this.bounds;
    if (!bounds) return;
    const raw = this.rawStartHeight + this.latestY - bounds.startY;
    this.target = this.clamp(raw);
    const overflow = raw - this.target;
    const limit = this.overscrollLimit(overflow);
    // Unit slope at the boundary; resistance rises smoothly and travel stays bounded.
    const resisted = limit > 0 ? limit * Math.abs(overflow) / (limit + Math.abs(overflow)) : 0;
    this.visual = this.target + Math.sign(overflow) * resisted;
    this.callbacks.visualHeight(this.visual);
    this.callbacks.heightChanged(this.target / bounds.viewportHeight * 100);
  }

  private overscrollLimit(overflow: number): number {
    if (!this.bounds) return 0;
    return overflow < 0 ? Math.min(32, this.bounds.minHeight / 3) : (this.bounds.overscrollPx ?? 48);
  }

  private clamp(height: number): number {
    return this.bounds ? Math.min(this.bounds.maxHeight, Math.max(this.bounds.minHeight, height)) : height;
  }

  private complete(): void {
    this.cancelFrame();
    this.phase = 'idle';
    this.bounds = null;
    this.callbacks.visualHeight(null);
    this.callbacks.activeChanged(false);
  }

  private cancelFrame(): void {
    if (this.frame !== null) cancelAnimationFrame(this.frame);
    this.frame = null;
  }
}
