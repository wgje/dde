import { afterEach, describe, expect, it, vi } from 'vitest';
import { TaskDetailResizeController, measureTaskDetailResizeContentHeight, type TaskDetailResizeBounds } from './flow-task-detail-resize.controller';

function setup() {
  let id = 0; const frames = new Map<number, FrameRequestCallback>();
  const cancelled = vi.fn((key: number) => { frames.delete(key); });
  vi.spyOn(globalThis, 'requestAnimationFrame').mockImplementation(callback => { const key = id++; frames.set(key, callback); return key; });
  vi.spyOn(globalThis, 'cancelAnimationFrame').mockImplementation(cancelled);
  const visualHeight = vi.fn(); const heightChanged = vi.fn(); const activeChanged = vi.fn();
  const reducedMotion = vi.fn(() => false);
  const controller = new TaskDetailResizeController({visualHeight, heightChanged, activeChanged, reducedMotion});
  const bounds: TaskDetailResizeBounds = {startY: 200, startHeight: 240, minHeight: 80, maxHeight: 300, viewportHeight: 1000};
  const tick = (time: number) => { const callbacks = [...frames.values()]; frames.clear(); for (const callback of callbacks) callback(time); };
  const height = () => visualHeight.mock.calls.at(-1)?.[0] as number | null;
  return {controller, bounds, frames, cancelled, visualHeight, heightChanged, activeChanged, reducedMotion, tick, height};
}

describe('Task detail drag elasticity', () => {
  afterEach(() => vi.restoreAllMocks());
  it('follows one to one in range and coalesces to the newest sample (including rAF id zero)', () => {
    const s=setup();s.controller.start(s.bounds);s.controller.move(170);s.controller.move(150);
    expect(s.frames.size).toBe(1);s.tick(0);expect(s.height()).toBe(190);expect(s.heightChanged).toHaveBeenLastCalledWith(19);
    s.controller.finish();s.tick(16);expect(s.height()).toBeNull();expect(s.activeChanged).toHaveBeenLastCalledWith(false);expect(s.frames.size).toBe(0);
  });
  it.each([[-500,80, -1],[800,300,1]])('resists beyond the boundary for y=%s without publishing overshoot', (y,limit,sign) => {
    const s=setup();s.controller.start(s.bounds);s.controller.move(y);s.tick(0);
    const first=s.height()!;expect((first-limit)*sign).toBeGreaterThan(0);expect(Math.abs(first-limit)).toBeLessThan(48);
    expect(s.heightChanged).toHaveBeenLastCalledWith(limit/10);
    s.controller.move(y+sign*1000);s.tick(16);const second=s.height()!;
    expect(Math.abs(second-first)).toBeLessThan(10);expect(Math.abs(second-limit)).toBeLessThan(48);
  });
  it('flushes a final move before the next animation frame on release', () => {
    const s=setup();s.controller.start(s.bounds);s.controller.move(180);s.controller.finish();
    expect(s.heightChanged).toHaveBeenLastCalledWith(22);expect(s.cancelled).toHaveBeenCalledWith(0);s.tick(0);expect(s.frames.size).toBe(0);
  });
  it.each([0,1000])('returns smoothly to the nearest boundary then restores intrinsic sizing for y=%s', y => {
    const s=setup();s.controller.start(s.bounds);s.controller.move(y);s.tick(0);const visual=s.height()!;
    s.controller.finish();let prior=Math.abs(visual-(y===0?80:300));
    for(let t=16;t<700;t+=16){s.tick(t);const height=s.height();if(height!==null){const gap=Math.abs(height-(y===0?80:300));expect(gap).toBeLessThanOrEqual(prior+0.001);prior=gap;}}
    expect(s.height()).toBeNull();expect(s.frames.size).toBe(0);expect(s.activeChanged).toHaveBeenLastCalledWith(false);
  });
  it('honors reduced motion without scheduling a rebound', () => {
    const s=setup();s.reducedMotion.mockReturnValue(true);s.controller.start(s.bounds);s.controller.move(1000);s.controller.finish();
    expect(s.height()).toBe(300);s.tick(0);expect(s.frames.size).toBe(0);expect(s.height()).toBeNull();expect(s.heightChanged).toHaveBeenLastCalledWith(30);
  });
  it('cancels an interrupted rebound and rejects late callbacks after owner teardown', () => {
    const s=setup();s.controller.start(s.bounds);s.controller.move(1000);s.controller.finish();
    const late=[...s.frames.values()][0];s.controller.cancel();s.visualHeight.mockClear();s.heightChanged.mockClear();late(100);
    expect(s.visualHeight).not.toHaveBeenCalled();expect(s.heightChanged).not.toHaveBeenCalled();expect(s.frames.size).toBe(0);
  });
  it('allows grabbing the current rebound again without retaining the previous animation', () => {
    const s=setup();s.controller.start(s.bounds);s.controller.move(1000);s.controller.finish();s.tick(0);
    const current=s.height()!;s.controller.start({...s.bounds,startHeight:current,startY:400});
    expect(s.activeChanged.mock.calls).toEqual([[true]]);expect(s.frames.size).toBe(0);s.controller.move(395);s.tick(20);expect(s.height()).toBeLessThan(current);expect(current-s.height()!).toBeLessThan(5);s.controller.cancel();
  });
  it.each([0,-1,NaN,Infinity])('rejects an invalid viewport %s without starting work', viewportHeight => {
    const s=setup();expect(s.controller.start({...s.bounds,viewportHeight})).toBe(false);expect(s.frames.size).toBe(0);expect(s.activeChanged).not.toHaveBeenCalled();
  });
  it('measures the gap between laid-out children and counts padding once', () => {
    const content=document.createElement('div');content.style.paddingBottom='4px';
    const first=document.createElement('div');const last=document.createElement('div');content.append(first,last);
    vi.spyOn(first,'getBoundingClientRect').mockReturnValue({top:10,bottom:30,height:20} as DOMRect);
    vi.spyOn(last,'getBoundingClientRect').mockReturnValue({top:38,bottom:74,height:36} as DOMRect);
    document.body.append(content);
    try { expect(measureTaskDetailResizeContentHeight(content)).toBe(68); }
    finally { content.remove(); }
  });
  it('does not start unbounded work for a nonfinite move', () => {
    const s=setup();s.controller.start(s.bounds);s.controller.move(NaN);s.controller.move(Infinity);expect(s.frames.size).toBe(0);s.controller.cancel();
  });
});
