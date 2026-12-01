import { describe, expect, it } from 'vitest';
import { containMinimapViewport, type MinimapWorldRect } from './flow-minimap-geometry';

describe('containMinimapViewport', () => {
  const view: MinimapWorldRect = { x: -180, y: -140, w: 360, h: 280 };

  it('keeps the requested zoom unchanged while the viewport has room', () => {
    expect(containMinimapViewport(view, null, 180, 140)).toBe(view);
    expect(containMinimapViewport(view, { x: -20, y: -20, w: 40, h: 40 }, 180, 140)).toBe(view);
  });

  it.each([[180, 140], [100, 80], [300, 80], [0, 0]])('contains all edges and corners without distorting or moving the zoom centre (%s x %s)', (width, height) => {
    const original = { ...view };
    for (const zoom of [0.2, 1, 2, 20]) {
      const zoomed = { x: view.x / zoom, y: view.y / zoom, w: view.w / zoom, h: view.h / zoom };
      for (const x of [-5000, -180, 0, 180, 5000]) {
        for (const y of [-5000, -140, 0, 140, 5000]) {
          const viewport = { x, y, w: 100 / zoom, h: 80 / zoom };
          const actual = containMinimapViewport(zoomed, viewport, width, height);
          const pixelsPerWorld = Math.min((width || 1) / actual.w, (height || 1) / actual.h);
          const initialPixelsPerWorld = Math.min((width || 1) / zoomed.w, (height || 1) / zoomed.h);
          const marginPx = Math.min(6, zoomed.w * initialPixelsPerWorld / 4, zoomed.h * initialPixelsPerWorld / 4);
          expect((viewport.x - actual.x) * pixelsPerWorld).toBeGreaterThanOrEqual(marginPx - 1e-8);
          expect((viewport.y - actual.y) * pixelsPerWorld).toBeGreaterThanOrEqual(marginPx - 1e-8);
          expect((actual.x + actual.w - viewport.x - viewport.w) * pixelsPerWorld).toBeGreaterThanOrEqual(marginPx - 1e-8);
          expect((actual.y + actual.h - viewport.y - viewport.h) * pixelsPerWorld).toBeGreaterThanOrEqual(marginPx - 1e-8);
          expect(actual.w / actual.h).toBeCloseTo(zoomed.w / zoomed.h);
          expect(actual.x + actual.w / 2).toBeCloseTo(0);
          expect(actual.y + actual.h / 2).toBeCloseTo(0);
        }
      }
    }
    expect(view).toEqual(original);
  });

  it('starts expanding before the viewport touches an edge, without a padding jump', () => {
    const atBoundary = containMinimapViewport(view, { x: 128, y: -20, w: 40, h: 40 }, 180, 140);
    const justBeyond = containMinimapViewport(view, { x: 128.001, y: -20, w: 40, h: 40 }, 180, 140);
    expect(atBoundary).toBe(view);
    expect(justBeyond.w).toBeGreaterThan(view.w);
    expect(justBeyond.w - view.w).toBeLessThan(0.01);
  });
});
